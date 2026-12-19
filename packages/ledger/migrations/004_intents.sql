-- Intents: what the customer asked for ("pay out USD 25", "add USD 100 by card"). An intent owns one or more legs (one call each to one
-- provider). Its status is DERIVED from its legs by the orchestrator, and, like a leg's, can only move along the edges listed here.
-- Also: legs now point at their intent with a tenant-safe foreign key, and the outbox gains a third kind of work: releasing pending funds.

create type intent_kind as enum ('payout', 'card_top_up');

-- The plan's earlier states (QUOTED, POLICY_EVALUATED, AWAITING_APPROVAL, APPROVED, ...) arrive with the authorization gateway; adding a value to an enum is a new migration.
create type intent_status as enum ('CREATED', 'RESERVED', 'EXECUTING', 'SETTLED', 'FAILED', 'RETURNED', 'CANCELED', 'EXCEPTION');

-- Needed so a foreign key can name the tenant too: a reference can then never cross tenants, even through a raw write.
alter table reservations add unique (id, tenant_id);

create table intents (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants (id),
  request_key    text not null check (length(request_key) between 1 and 255),   -- idempotency of creating the intent
  kind           intent_kind not null,
  wallet         text not null check (wallet ~ '^[a-z0-9_\-\.]{1,100}$'),        -- the customer wallet whose accounts are used
  provider       text not null check (length(provider) between 1 and 100),
  evidence       evidence not null,
  asset          jsonb not null,
  units          numeric(78, 0) not null check (units > 0 and units = trunc(units)),
  reservation_id uuid,                                                           -- the funds hold; payouts have one, top-ups do not
  status         intent_status not null default 'CREATED',
  status_reason  text check (status_reason is null or length(status_reason) <= 500),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (tenant_id, request_key),
  unique (id, tenant_id),
  foreign key (reservation_id, tenant_id) references reservations (id, tenant_id),
  check ((kind = 'payout') = (reservation_id is not null))
);

alter table legs add foreign key (intent_id, tenant_id) references intents (id, tenant_id);

create table intent_transitions (
  from_status intent_status not null,
  to_status   intent_status not null,
  primary key (from_status, to_status)
);
insert into intent_transitions (from_status, to_status) values
  ('CREATED',   'RESERVED'),
  ('CREATED',   'EXECUTING'),
  ('CREATED',   'FAILED'),
  ('CREATED',   'CANCELED'),
  ('CREATED',   'EXCEPTION'),
  ('RESERVED',  'EXECUTING'),
  ('RESERVED',  'FAILED'),
  ('RESERVED',  'CANCELED'),
  ('RESERVED',  'EXCEPTION'),
  ('EXECUTING', 'SETTLED'),
  ('EXECUTING', 'FAILED'),
  ('EXECUTING', 'RETURNED'),
  ('EXECUTING', 'CANCELED'),
  ('EXECUTING', 'EXCEPTION'),
  ('SETTLED',   'RETURNED'),
  ('SETTLED',   'EXCEPTION');
-- FAILED, RETURNED, CANCELED and EXCEPTION have no outgoing edges.

create table intent_status_log (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null,
  intent_id   uuid not null,
  from_status intent_status,
  to_status   intent_status not null,
  reason      text,
  at          timestamptz not null default now(),
  foreign key (intent_id, tenant_id) references intents (id, tenant_id)
);
create index intent_status_log_intent_idx on intent_status_log (intent_id, id);

create function intents_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'intents are never deleted' using errcode = 'P0001';
  end if;
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.request_key is distinct from old.request_key
     or new.kind is distinct from old.kind
     or new.wallet is distinct from old.wallet
     or new.provider is distinct from old.provider
     or new.evidence is distinct from old.evidence
     or new.asset is distinct from old.asset
     or new.units is distinct from old.units
     or new.reservation_id is distinct from old.reservation_id
     or new.created_at is distinct from old.created_at then
    raise exception 'an intent''s identity (tenant, request, kind, wallet, provider, evidence, asset, amount, reservation) never changes' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status
     and not exists (select 1 from intent_transitions t where t.from_status = old.status and t.to_status = new.status) then
    raise exception 'illegal intent transition % -> %', old.status, new.status using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger intents_guard before update or delete on intents
  for each row execute function intents_guard();
create trigger intents_no_truncate before truncate on intents
  for each statement execute function ledger_append_only();

create function intents_log_status() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    insert into intent_status_log (tenant_id, intent_id, from_status, to_status, reason) values (new.tenant_id, new.id, null, new.status, new.status_reason);
  elsif new.status is distinct from old.status then
    insert into intent_status_log (tenant_id, intent_id, from_status, to_status, reason) values (new.tenant_id, new.id, old.status, new.status, new.status_reason);
  end if;
  return null;
end $$;
create trigger intents_log_status after insert or update on intents
  for each row execute function intents_log_status();

create trigger intent_status_log_append_only before update or delete on intent_status_log
  for each row execute function ledger_append_only();
create trigger intent_status_log_no_truncate before truncate on intent_status_log
  for each statement execute function ledger_append_only();

-- Releasing pending funds to available is scheduled work: an outbox row that is not claimable until the hold window has passed.
alter table outbox drop constraint outbox_kind_check;
alter table outbox add constraint outbox_kind_check check (kind in ('leg.submit', 'leg.lookup', 'leg.release'));

-- --------------------------------------------------------------- policies
do $$
declare t text;
begin
  foreach t in array array['intents', 'intent_status_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant()) with check (tenant_id = app_tenant())', t);
  end loop;
end $$;
create policy log_writer on intent_status_log for insert to migrator with check (true);

-- -------------------------------------------------------------- ownership
do $$
declare t text; f record;
begin
  foreach t in array array['intents', 'intent_transitions', 'intent_status_log'] loop
    execute format('alter table %I owner to migrator', t);
  end loop;
  foreach t in array array['intent_kind', 'intent_status'] loop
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

-- ----------------------------------------------------------------- grants
grant select on intents, intent_transitions, intent_status_log to app_rw, worker, readonly;
-- Same split as legs: the request path creates an intent; only the worker moves it along the state machine.
grant insert on intents to app_rw;
grant update (status, status_reason) on intents to worker;
