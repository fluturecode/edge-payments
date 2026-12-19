-- ADR-004: double-entry ledger with database-enforced invariants.
-- Amounts are numeric(78,0) atomic units (never float, never bigint: bigint overflows at ~9.22 of an 18-decimal token).
-- Tenant isolation via row-level security and database roles is ADR-005 and lands in a separate migration.
-- Until then post_entry already refuses to act unless the transaction declares the tenant it acts for.

create extension if not exists pgcrypto;

create table tenants (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(name) between 1 and 200),
  created_at timestamptz not null default now()
);

create type account_kind as enum ('asset', 'liability', 'revenue', 'expense', 'clearing');
create type entry_side as enum ('debit', 'credit');
create type evidence as enum ('mock', 'simulated', 'sandbox', 'testnet');
create type reservation_status as enum ('held', 'released', 'consumed');

-- Accounts: one row per bucket of money, per tenant, per asset (chart of accounts in docs/flows/accounting-policy.md).
create table accounts (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id),
  code             text not null check (code ~ '^[a-z0-9_:\-\.]+$' and length(code) <= 200),
  asset_key        text not null check (length(asset_key) between 1 and 300),
  kind             account_kind not null,
  non_negative     boolean not null default false,
  is_reserved_pool boolean not null default false,
  created_at       timestamptz not null default now(),
  unique (tenant_id, code, asset_key),
  -- Targets for composite foreign keys: a line's asset must equal its account's asset, a balance row's flag must equal the account's.
  unique (id, asset_key),
  unique (id, non_negative),
  check (not is_reserved_pool or (kind = 'liability' and non_negative))
);

-- Debit-normal kinds increase on debit; credit-normal kinds increase on credit.
create function account_normal_side(k account_kind) returns entry_side
language sql immutable as $$
  select case when k in ('asset', 'expense', 'clearing') then 'debit'::entry_side else 'credit'::entry_side end
$$;

create table account_balances (
  account_id   uuid primary key,
  non_negative boolean not null,
  balance      numeric(78, 0) not null default 0 check (balance = trunc(balance)),
  updated_at   timestamptz not null default now(),
  foreign key (account_id, non_negative) references accounts (id, non_negative),
  -- Concurrency-safe overdraft protection: two simultaneous spends cannot both pass this CHECK.
  check (not non_negative or balance >= 0)
);

create table journal_entries (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants (id),
  idempotency_key   text not null check (length(idempotency_key) between 1 and 255),
  payload_hash      text not null,
  reference         text not null check (length(reference) <= 500),
  evidence          evidence not null,
  reverses_entry_id uuid references journal_entries (id),
  posted_at         timestamptz not null default now(),
  unique (tenant_id, idempotency_key),
  unique (reverses_entry_id),
  unique (id, tenant_id)
);

create table journal_lines (
  id         bigint generated always as identity primary key,
  entry_id   uuid not null,
  tenant_id  uuid not null,
  account_id uuid not null,
  asset_key  text not null,
  side       entry_side not null,
  units      numeric(78, 0) not null check (units > 0 and units = trunc(units)),
  foreign key (entry_id, tenant_id) references journal_entries (id, tenant_id),
  foreign key (account_id, asset_key) references accounts (id, asset_key)
);
create index journal_lines_entry_idx on journal_lines (entry_id);
create index journal_lines_account_idx on journal_lines (account_id);

-- State index for holds. It stores NO amount: the amount lives in the hold entry's lines (single source of truth).
create table reservations (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id),
  hold_entry_id       uuid not null unique references journal_entries (id),
  available_account   uuid not null references accounts (id),
  reserved_account    uuid not null references accounts (id),
  status              reservation_status not null default 'held',
  expires_at          timestamptz,
  settled_entry_id    uuid references journal_entries (id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check ((status = 'held') = (settled_entry_id is null))
);
create index reservations_reserved_account_idx on reservations (reserved_account) where status = 'held';

-- Every new account gets a zero balance row.
create function accounts_create_balance() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into account_balances (account_id, non_negative) values (new.id, new.non_negative);
  return new;
end $$;
create trigger accounts_create_balance after insert on accounts
  for each row execute function accounts_create_balance();

-- Account identity never changes after creation.
create function accounts_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'accounts are immutable' using errcode = 'P0001';
end $$;
create trigger accounts_immutable before update or delete on accounts
  for each row execute function accounts_immutable();

-- Append-only history. Corrections are compensating entries, never edits.
create function ledger_append_only() returns trigger language plpgsql as $$
begin
  raise exception '% on % is not allowed: the ledger is append-only', tg_op, tg_table_name using errcode = 'P0001';
end $$;
create trigger journal_entries_append_only before update or delete on journal_entries
  for each row execute function ledger_append_only();
create trigger journal_lines_append_only before update or delete on journal_lines
  for each row execute function ledger_append_only();
create trigger journal_entries_no_truncate before truncate on journal_entries
  for each statement execute function ledger_append_only();
create trigger journal_lines_no_truncate before truncate on journal_lines
  for each statement execute function ledger_append_only();

-- An entry has at least two lines and, for every asset, debits equal credits.
create function check_entry_balanced(p_entry uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  line_count int;
  bad record;
begin
  select count(*) into line_count from journal_lines where entry_id = p_entry;
  if line_count < 2 then
    raise exception 'entry % has % line(s); at least two are required', p_entry, line_count using errcode = '23514';
  end if;
  select asset_key,
         sum(units) filter (where side = 'debit') as debits,
         sum(units) filter (where side = 'credit') as credits
    into bad
    from journal_lines where entry_id = p_entry
    group by asset_key
    having coalesce(sum(units) filter (where side = 'debit'), 0) <> coalesce(sum(units) filter (where side = 'credit'), 0)
    limit 1;
  if found then
    raise exception 'entry % is unbalanced for asset %: debits % <> credits %', p_entry, bad.asset_key, coalesce(bad.debits, 0), coalesce(bad.credits, 0)
      using errcode = '23514';
  end if;
end $$;

create function journal_entry_balanced_trigger() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform check_entry_balanced(new.id);
  return null;
end $$;
create function journal_line_balanced_trigger() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform check_entry_balanced(new.entry_id);
  return null;
end $$;
-- Deferred: evaluated at COMMIT, so lines can be inserted one by one, and an entry with zero lines is caught too.
create constraint trigger journal_entries_balanced after insert on journal_entries
  deferrable initially deferred for each row execute function journal_entry_balanced_trigger();
create constraint trigger journal_lines_balanced after insert on journal_lines
  deferrable initially deferred for each row execute function journal_line_balanced_trigger();

-- The reserved pool of an account must equal the sum of its held reservations (amounts come from the hold entries).
create function check_reservation_agreement(p_account uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  pool boolean;
  bal numeric(78, 0);
  held numeric(78, 0);
begin
  select a.is_reserved_pool, b.balance into pool, bal
    from accounts a join account_balances b on b.account_id = a.id where a.id = p_account;
  if not coalesce(pool, false) then return; end if;
  select coalesce(sum(l.units), 0) into held
    from reservations r
    join journal_lines l on l.entry_id = r.hold_entry_id and l.account_id = r.reserved_account and l.side = 'credit'
   where r.reserved_account = p_account and r.status = 'held';
  if bal <> held then
    raise exception 'reserved pool % holds % but held reservations total %', p_account, bal, held using errcode = '23514';
  end if;
end $$;

create function balances_agreement_trigger() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform check_reservation_agreement(new.account_id);
  return null;
end $$;
create function reservations_agreement_trigger() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform check_reservation_agreement(new.reserved_account);
  return null;
end $$;
create constraint trigger balances_reservation_agreement after insert or update on account_balances
  deferrable initially deferred for each row execute function balances_agreement_trigger();
create constraint trigger reservations_reservation_agreement after insert or update on reservations
  deferrable initially deferred for each row execute function reservations_agreement_trigger();

-- The tenant a transaction acts for. Fails closed: no declared tenant means no posting.
create function current_tenant() returns uuid language plpgsql stable as $$
declare t text := current_setting('app.tenant_id', true);
begin
  if t is null or t = '' then
    raise exception 'no tenant declared for this transaction (set app.tenant_id)' using errcode = '42501';
  end if;
  return t::uuid;
end $$;

-- The only write path for entries (ADR-004 #8). Idempotent: a retry with the same key and payload returns the original entry;
-- the same key with a different payload is an error. Balance rows are locked in a fixed order to prevent deadlocks.
-- p_lines is a JSON array of {"account_id": uuid, "side": "debit"|"credit", "units": "<base-10 integer string>"}.
create function post_entry(
  p_tenant uuid,
  p_idempotency_key text,
  p_reference text,
  p_evidence evidence,
  p_lines jsonb,
  p_reverses uuid default null
) returns table (entry_id uuid, replayed boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_hash text;
  v_entry uuid;
  v_existing record;
  v_line record;
  v_acct record;
  v_delta numeric(78, 0);
  v_n int;
begin
  if p_tenant is distinct from current_tenant() then
    raise exception 'tenant mismatch: transaction acts for a different tenant' using errcode = '42501';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) < 2 then
    raise exception 'an entry needs at least two lines' using errcode = '23514';
  end if;

  -- Units must be plain positive base-10 integer strings. Casting '5.5' to numeric(78,0) would silently round, so reject first.
  if exists (
    select 1 from jsonb_array_elements(p_lines) l
     where jsonb_typeof(l -> 'units') is distinct from 'string'
        or (l ->> 'units') !~ '^[1-9][0-9]{0,77}$'
        or (l ->> 'side') not in ('debit', 'credit')
  ) then
    raise exception 'every line needs side debit|credit and units as a positive base-10 integer string' using errcode = '22023';
  end if;

  -- Canonical payload hash so a replay can be told apart from a conflicting reuse of the key.
  select encode(sha256(convert_to(
           coalesce(p_reference, '') || '|' || p_evidence::text || '|' || coalesce(p_reverses::text, '') || '|' ||
           coalesce((select string_agg((l ->> 'account_id') || ':' || (l ->> 'side') || ':' || (l ->> 'units'), ',' order by (l ->> 'account_id'), (l ->> 'side'), (l ->> 'units'))
                       from jsonb_array_elements(p_lines) l), ''),
           'UTF8')), 'hex') into v_hash;

  insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence, reverses_entry_id)
  values (p_tenant, p_idempotency_key, v_hash, p_reference, p_evidence, p_reverses)
  on conflict (tenant_id, idempotency_key) do nothing
  returning id into v_entry;

  if v_entry is null then
    select e.id, e.payload_hash into v_existing from journal_entries e
     where e.tenant_id = p_tenant and e.idempotency_key = p_idempotency_key;
    if v_existing.payload_hash <> v_hash then
      raise exception 'idempotency key % was already used with a different request', p_idempotency_key using errcode = '23505';
    end if;
    return query select v_existing.id, true;
    return;
  end if;

  -- Insert lines. The asset comes from the account row, never from the caller. Accounts must belong to this tenant.
  for v_line in
    select (l ->> 'account_id')::uuid as account_id, (l ->> 'side')::entry_side as side, (l ->> 'units')::numeric(78, 0) as units
      from jsonb_array_elements(p_lines) l
  loop
    select a.asset_key into v_acct from accounts a where a.id = v_line.account_id and a.tenant_id = p_tenant;
    if not found then
      raise exception 'account % does not exist for this tenant', v_line.account_id using errcode = '23503';
    end if;
    insert into journal_lines (entry_id, tenant_id, account_id, asset_key, side, units)
    values (v_entry, p_tenant, v_line.account_id, v_acct.asset_key, v_line.side, v_line.units);
  end loop;

  -- Fail early with a clear message; the deferred triggers remain the backstop for any other write path.
  perform check_entry_balanced(v_entry);

  -- Update balances: one UPDATE per account, always in ascending account id order, each taking the row lock.
  for v_line in
    select l.account_id,
           sum(case when l.side = account_normal_side(a.kind) then l.units else -l.units end) as delta
      from journal_lines l join accounts a on a.id = l.account_id
     where l.entry_id = v_entry
     group by l.account_id
     order by l.account_id
  loop
    update account_balances set balance = balance + v_line.delta, updated_at = now()
     where account_id = v_line.account_id;
  end loop;

  return query select v_entry, false;
end $$;

-- Reverse an entry: a new entry with every side flipped, linked by reverses_entry_id. Both stay visible.
create function reverse_entry(p_tenant uuid, p_entry uuid, p_idempotency_key text, p_reference text)
returns table (entry_id uuid, replayed boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ev evidence;
  v_lines jsonb;
begin
  if p_tenant is distinct from current_tenant() then
    raise exception 'tenant mismatch: transaction acts for a different tenant' using errcode = '42501';
  end if;
  select e.evidence into v_ev from journal_entries e where e.id = p_entry and e.tenant_id = p_tenant;
  if not found then
    raise exception 'entry % does not exist for this tenant', p_entry using errcode = '23503';
  end if;
  select jsonb_agg(jsonb_build_object(
           'account_id', l.account_id,
           'side', case when l.side = 'debit' then 'credit' else 'debit' end,
           'units', l.units::text)) into v_lines
    from journal_lines l where l.entry_id = p_entry;
  return query select * from post_entry(p_tenant, p_idempotency_key, p_reference, v_ev, v_lines, p_entry);
end $$;

-- Reservations. A hold is a balanced entry available -> reserved; the reservations row is only a state index.
create function reserve_funds(
  p_tenant uuid, p_idempotency_key text, p_available uuid, p_reserved uuid, p_units numeric, p_evidence evidence,
  p_expires_at timestamptz default null
) returns table (reservation_id uuid, entry_id uuid, replayed boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_entry uuid;
  v_replayed boolean;
  v_res uuid;
  v_pool boolean;
begin
  if p_tenant is distinct from current_tenant() then
    raise exception 'tenant mismatch: transaction acts for a different tenant' using errcode = '42501';
  end if;
  select a.is_reserved_pool into v_pool from accounts a where a.id = p_reserved and a.tenant_id = p_tenant;
  if not coalesce(v_pool, false) then
    raise exception 'account % is not a reserved pool for this tenant', p_reserved using errcode = '23514';
  end if;

  select pe.entry_id, pe.replayed into v_entry, v_replayed from post_entry(
    p_tenant, p_idempotency_key, 'reservation hold', p_evidence,
    jsonb_build_array(
      jsonb_build_object('account_id', p_available, 'side', 'debit', 'units', p_units::text),
      jsonb_build_object('account_id', p_reserved, 'side', 'credit', 'units', p_units::text)
    )) pe;

  if v_replayed then
    select r.id into v_res from reservations r where r.hold_entry_id = v_entry;
    return query select v_res, v_entry, true;
    return;
  end if;

  insert into reservations (tenant_id, hold_entry_id, available_account, reserved_account, expires_at)
  values (p_tenant, v_entry, p_available, p_reserved, p_expires_at)
  returning id into v_res;
  return query select v_res, v_entry, false;
end $$;

-- Release a hold back to available, or consume it into a destination account (for example payout in flight).
create function settle_reservation(
  p_tenant uuid, p_reservation uuid, p_idempotency_key text, p_outcome reservation_status, p_destination uuid default null
) returns table (entry_id uuid, replayed boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r reservations%rowtype;
  v_units numeric(78, 0);
  v_ev evidence;
  v_entry uuid;
  v_replayed boolean;
begin
  if p_tenant is distinct from current_tenant() then
    raise exception 'tenant mismatch: transaction acts for a different tenant' using errcode = '42501';
  end if;
  if p_outcome not in ('released', 'consumed') then
    raise exception 'outcome must be released or consumed' using errcode = '22023';
  end if;
  if p_outcome = 'consumed' and p_destination is null then
    raise exception 'consuming a reservation needs a destination account' using errcode = '22023';
  end if;

  select * into r from reservations where id = p_reservation and tenant_id = p_tenant for update;
  if not found then
    raise exception 'reservation % does not exist for this tenant', p_reservation using errcode = '23503';
  end if;

  -- A replay of an already-settled reservation returns the settling entry.
  if r.status <> 'held' then
    select e.id into v_entry from journal_entries e where e.tenant_id = p_tenant and e.idempotency_key = p_idempotency_key;
    if v_entry is not null and v_entry = r.settled_entry_id then
      return query select v_entry, true;
      return;
    end if;
    raise exception 'reservation % is already %', p_reservation, r.status using errcode = '23514';
  end if;

  select l.units, e.evidence into v_units, v_ev
    from journal_lines l join journal_entries e on e.id = l.entry_id
   where l.entry_id = r.hold_entry_id and l.account_id = r.reserved_account and l.side = 'credit';

  select pe.entry_id, pe.replayed into v_entry, v_replayed from post_entry(
    p_tenant, p_idempotency_key, 'reservation ' || p_outcome::text, v_ev,
    jsonb_build_array(
      jsonb_build_object('account_id', r.reserved_account, 'side', 'debit', 'units', v_units::text),
      jsonb_build_object('account_id', case when p_outcome = 'released' then r.available_account else p_destination end,
                         'side', 'credit', 'units', v_units::text)
    )) pe;

  update reservations set status = p_outcome, settled_entry_id = v_entry, updated_at = now() where id = r.id;
  return query select v_entry, false;
end $$;

-- Operational check and test oracle: stored balances must equal the sum of lines.
create function verify_balances(p_tenant uuid)
returns table (account_id uuid, stored numeric, computed numeric)
language sql stable as $$
  select a.id, b.balance,
         coalesce(sum(case when l.side = account_normal_side(a.kind) then l.units else -l.units end), 0)
    from accounts a
    join account_balances b on b.account_id = a.id
    left join journal_lines l on l.account_id = a.id
   where a.tenant_id = p_tenant
   group by a.id, b.balance
  having b.balance <> coalesce(sum(case when l.side = account_normal_side(a.kind) then l.units else -l.units end), 0)
$$;

-- Deferred constraint triggers fire at COMMIT in the committing role's context, so the checks they call run with the owner's
-- privileges (security definer). That makes them callable-by-anyone helpers unless we lock them: revoke execute from public.
-- Triggers do not need the caller to hold execute.
revoke all on function check_entry_balanced(uuid) from public;
revoke all on function check_reservation_agreement(uuid) from public;
revoke all on function accounts_create_balance() from public;
revoke all on function journal_entry_balanced_trigger() from public;
revoke all on function journal_line_balanced_trigger() from public;
revoke all on function balances_agreement_trigger() from public;
revoke all on function reservations_agreement_trigger() from public;

-- Nothing else is callable by default. Roles and grants arrive with ADR-005.
revoke all on function post_entry(uuid, text, text, evidence, jsonb, uuid) from public;
revoke all on function reverse_entry(uuid, uuid, text, text) from public;
revoke all on function reserve_funds(uuid, text, uuid, uuid, numeric, evidence, timestamptz) from public;
revoke all on function settle_reservation(uuid, uuid, text, reservation_status, uuid) from public;
revoke all on function verify_balances(uuid) from public;
