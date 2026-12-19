-- ADR-003: legs (one call to one provider) and their state machine, the transactional outbox, and the idempotent inbox.
-- ADR-005 #4: the worker's cross-tenant claim policy on outbox and inbox.
--
-- 1. A leg's status can only change along the edges listed in leg_transitions. The database refuses anything else, so a bug
--    (or a hostile caller) cannot move a SETTLED leg back to PENDING, or resurrect a FAILED one.
-- 2. Every status change is written to leg_status_log by a trigger, so the history cannot be skipped or edited.
-- 3. The outbox row that says "call the provider" is inserted in the same transaction that creates the leg, so the intent to call
--    and the state change commit together or not at all. A worker claims rows with FOR UPDATE SKIP LOCKED and a lease.
-- 4. The inbox dedupes provider events on (tenant, provider, account, event id).
-- 5. Same tenancy rules as the ledger: FORCE row-level security, objects owned by migrator, narrow per-role grants.

create type leg_kind as enum (
  'card_collection', 'bank_pull', 'fx_conversion', 'onramp', 'chain_transfer', 'offramp', 'local_payout', 'simulated_handoff'
);

create type leg_status as enum (
  'PLANNED', 'SUBMITTING', 'SUBMITTED', 'PENDING', 'SETTLED', 'FAILED', 'RETURNED', 'CANCELED', 'UNKNOWN', 'EXCEPTION'
);

-- Shared by outbox and inbox rows: READY (waiting), LEASED (a worker has it), DONE, DEAD (given up; a human must look).
create type work_status as enum ('READY', 'LEASED', 'DONE', 'DEAD');

-- ------------------------------------------------------------------ legs
create table legs (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id),
  intent_id           uuid,                          -- the customer-level request this leg serves; the intents table arrives with the intent state machine
  request_key         text not null check (length(request_key) between 1 and 255),  -- idempotency of creating the leg
  kind                leg_kind not null,
  provider            text not null check (length(provider) between 1 and 100),
  evidence            evidence not null,
  asset               jsonb not null,                -- the full AssetId, so decimals and network are never guessed from a key
  units               numeric(78, 0) not null check (units > 0 and units = trunc(units)),
  provider_ref        text check (provider_ref is null or length(provider_ref) between 1 and 255),
  status              leg_status not null default 'PLANNED',
  status_reason       text check (status_reason is null or length(status_reason) <= 500),
  inconclusive_lookups int not null default 0 check (inconclusive_lookups >= 0),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (tenant_id, request_key),
  unique (id, tenant_id)
);
create index legs_open_idx on legs (tenant_id, status) where status in ('PLANNED', 'SUBMITTING', 'SUBMITTED', 'PENDING', 'UNKNOWN');
create index legs_provider_ref_idx on legs (tenant_id, provider, provider_ref) where provider_ref is not null;

-- The legal edges. This is reference data: nobody but the migrator can change it, and a test pins it against the TypeScript copy.
create table leg_transitions (
  from_status leg_status not null,
  to_status   leg_status not null,
  primary key (from_status, to_status)
);
insert into leg_transitions (from_status, to_status) values
  ('PLANNED',    'SUBMITTING'),
  ('PLANNED',    'CANCELED'),
  -- SUBMITTING is the dangerous moment: the call may or may not have reached the provider.
  ('SUBMITTING', 'SUBMITTED'),
  ('SUBMITTING', 'PENDING'),
  ('SUBMITTING', 'FAILED'),     -- the provider rejected it, or confirmed it never received it and we gave up
  ('SUBMITTING', 'PLANNED'),    -- the provider confirmed it never received it: safe to try again
  ('SUBMITTING', 'UNKNOWN'),    -- timeout or crash: we cannot tell. Look it up; never blindly retry.
  ('SUBMITTED',  'PENDING'),
  ('SUBMITTED',  'SETTLED'),
  ('SUBMITTED',  'FAILED'),
  ('SUBMITTED',  'RETURNED'),
  ('SUBMITTED',  'EXCEPTION'),
  ('PENDING',    'SETTLED'),
  ('PENDING',    'FAILED'),
  ('PENDING',    'RETURNED'),
  ('PENDING',    'CANCELED'),
  ('PENDING',    'EXCEPTION'),
  ('SETTLED',    'RETURNED'),   -- a settled payment can still come back (ACH return, dispute): a compensating entry, never an edit
  ('SETTLED',    'EXCEPTION'),  -- the provider's later events contradict what we recorded
  ('UNKNOWN',    'SUBMITTED'),  -- a lookup or webhook resolved the ambiguity
  ('UNKNOWN',    'PENDING'),
  ('UNKNOWN',    'SETTLED'),
  ('UNKNOWN',    'FAILED'),
  ('UNKNOWN',    'RETURNED'),
  ('UNKNOWN',    'EXCEPTION');  -- N inconclusive lookups: a human decides. Terminal.
-- FAILED, RETURNED, CANCELED and EXCEPTION have no outgoing edges.

create table leg_status_log (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null,
  leg_id      uuid not null,
  from_status leg_status,
  to_status   leg_status not null,
  reason      text,
  at          timestamptz not null default now(),
  foreign key (leg_id, tenant_id) references legs (id, tenant_id)
);
create index leg_status_log_leg_idx on leg_status_log (leg_id, id);

create function legs_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'legs are never deleted' using errcode = 'P0001';
  end if;
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.intent_id is distinct from old.intent_id
     or new.request_key is distinct from old.request_key
     or new.kind is distinct from old.kind
     or new.provider is distinct from old.provider
     or new.evidence is distinct from old.evidence
     or new.asset is distinct from old.asset
     or new.units is distinct from old.units
     or new.created_at is distinct from old.created_at then
    raise exception 'a leg''s identity (tenant, request, kind, provider, evidence, asset, amount) never changes' using errcode = 'P0001';
  end if;
  if old.provider_ref is not null and new.provider_ref is distinct from old.provider_ref then
    raise exception 'a leg''s provider reference is set once and never changes' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status
     and not exists (select 1 from leg_transitions t where t.from_status = old.status and t.to_status = new.status) then
    raise exception 'illegal leg transition % -> %', old.status, new.status using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger legs_guard before update or delete on legs
  for each row execute function legs_guard();
create trigger legs_no_truncate before truncate on legs
  for each statement execute function ledger_append_only();

-- The history is written by the database, not by callers, so it cannot be skipped. SECURITY DEFINER because no role may insert into it directly.
create function legs_log_status() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    insert into leg_status_log (tenant_id, leg_id, from_status, to_status, reason) values (new.tenant_id, new.id, null, new.status, new.status_reason);
  elsif new.status is distinct from old.status then
    insert into leg_status_log (tenant_id, leg_id, from_status, to_status, reason) values (new.tenant_id, new.id, old.status, new.status, new.status_reason);
  end if;
  return null;
end $$;
create trigger legs_log_status after insert or update on legs
  for each row execute function legs_log_status();

create trigger leg_status_log_append_only before update or delete on leg_status_log
  for each row execute function ledger_append_only();
create trigger leg_status_log_no_truncate before truncate on leg_status_log
  for each statement execute function ledger_append_only();

-- ---------------------------------------------------------------- outbox
-- Our decision to call a provider, committed in the same transaction as the leg and the funds hold. Rows carry ids, never sensitive data.
create table outbox (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id),
  leg_id           uuid not null,
  kind             text not null check (kind in ('leg.submit', 'leg.lookup')),
  status           work_status not null default 'READY',
  attempts         int not null default 0 check (attempts >= 0),
  available_at     timestamptz not null default now(),   -- not before this time (backoff)
  lease_owner      text check (lease_owner is null or length(lease_owner) <= 200),
  lease_token      uuid,                                 -- fresh on every claim; only the holder of the current token may finish the row (fencing)
  lease_expires_at timestamptz,
  note             text check (note is null or length(note) <= 500),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  completed_at     timestamptz,
  foreign key (leg_id, tenant_id) references legs (id, tenant_id),
  check ((status = 'LEASED') = (lease_token is not null)),
  check (lease_token is null or (lease_owner is not null and lease_expires_at is not null)),
  check ((status in ('DONE', 'DEAD')) = (completed_at is not null))
);
-- Enqueueing the same work twice is a no-op while the first is still open.
create unique index outbox_one_open_per_leg_kind on outbox (tenant_id, leg_id, kind) where status in ('READY', 'LEASED');
create index outbox_claim_idx on outbox (available_at) where status in ('READY', 'LEASED');

-- ----------------------------------------------------------------- inbox
-- Verified provider events. The webhook endpoint verifies the signature over the raw body first, then writes here and returns quickly.
create table inbox (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id),
  provider         text not null check (length(provider) between 1 and 100),
  provider_account text not null default 'default' check (length(provider_account) between 1 and 200),
  event_id         text not null check (length(event_id) between 1 and 255),
  payload          jsonb not null,
  status           work_status not null default 'READY',
  attempts         int not null default 0 check (attempts >= 0),
  available_at     timestamptz not null default now(),
  lease_owner      text check (lease_owner is null or length(lease_owner) <= 200),
  lease_token      uuid,
  lease_expires_at timestamptz,
  note             text check (note is null or length(note) <= 500),
  received_at      timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  completed_at     timestamptz,
  -- The tenant is part of the key: a unique index ignores row-level security, so without it one tenant could learn that another
  -- tenant had received a given event id.
  unique (tenant_id, provider, provider_account, event_id),
  check ((status = 'LEASED') = (lease_token is not null)),
  check (lease_token is null or (lease_owner is not null and lease_expires_at is not null)),
  check ((status in ('DONE', 'DEAD')) = (completed_at is not null))
);
create index inbox_claim_idx on inbox (available_at) where status in ('READY', 'LEASED');

-- The payload of a received event is evidence of what the provider said. It never changes after it is stored.
create function inbox_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'inbox rows are never deleted' using errcode = 'P0001';
  end if;
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.provider is distinct from old.provider
     or new.provider_account is distinct from old.provider_account
     or new.event_id is distinct from old.event_id
     or new.payload is distinct from old.payload
     or new.received_at is distinct from old.received_at then
    raise exception 'a received event is immutable' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger inbox_guard before update or delete on inbox
  for each row execute function inbox_guard();

-- --------------------------------------------------------------- policies
do $$
declare t text;
begin
  foreach t in array array['legs', 'leg_status_log', 'outbox', 'inbox'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant()) with check (tenant_id = app_tenant())', t);
  end loop;
end $$;

-- The status log is written only by the SECURITY DEFINER trigger above, which runs as migrator. Under FORCE the owner is subject to policies,
-- so it needs its own: it may insert, and nothing else. The tenant_id it writes comes from the leg row that was just changed, and that
-- change already passed the legs policy, so this cannot be used to write another tenant's history.
create policy log_writer on leg_status_log for insert to migrator with check (true);

-- ADR-005 #4: the worker may look at and lease outbox and inbox rows across tenants, and nothing else. After claiming a row it opens a
-- tenant-scoped transaction to do the work. Narrowed to SELECT and UPDATE (the ADR sketched USING (true) for all commands): the worker
-- can never insert a row for a tenant it has not declared. Column-level grants below stop it rewriting anything but lease bookkeeping.
create policy worker_claim_select on outbox for select to worker using (true);
create policy worker_claim_update on outbox for update to worker using (true) with check (true);
create policy worker_claim_select on inbox for select to worker using (true);
create policy worker_claim_update on inbox for update to worker using (true) with check (true);

-- -------------------------------------------------------------- ownership
do $$
declare t text; f record;
begin
  foreach t in array array['legs', 'leg_transitions', 'leg_status_log', 'outbox', 'inbox'] loop
    execute format('alter table %I owner to migrator', t);
  end loop;
  foreach t in array array['leg_kind', 'leg_status', 'work_status'] loop
    execute format('alter type %I owner to migrator', t);
  end loop;
  for f in
    select p.oid::regprocedure::text as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prokind = 'f'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('alter function %s owner to migrator', f.sig);
  end loop;
end $$;
-- Identity sequences are owned by the table's owner automatically; the log's sequence follows its table.

-- ----------------------------------------------------------------- grants
grant select on legs, leg_transitions, leg_status_log, outbox, inbox to app_rw, worker, readonly;

-- The request path creates a leg and its outbox row, and receives provider events. It never changes a leg's status:
-- only the worker, which talks to providers, moves a leg along the state machine.
grant insert on legs, outbox, inbox to app_rw;

-- The worker moves legs, leases and finishes work, and enqueues follow-up work (for example a lookup after an ambiguous call).
grant update (status, status_reason, provider_ref, inconclusive_lookups) on legs to worker;
grant insert on outbox to worker;
grant update (status, attempts, available_at, lease_owner, lease_token, lease_expires_at, note, updated_at, completed_at) on outbox to worker;
grant update (status, attempts, available_at, lease_owner, lease_token, lease_expires_at, note, updated_at, completed_at) on inbox to worker;
