-- ADR-005: row-level tenant isolation and least-privilege database roles.
--
-- 1. Every tenant table gets ENABLE + FORCE ROW LEVEL SECURITY. Policies read the tenant declared for the transaction
--    (set_config('app.tenant_id', ..., true)). No declared tenant means no rows visible and no rows writable (fail closed).
-- 2. Four NOLOGIN group roles: migrator, app_rw, worker, readonly. None is superuser or BYPASSRLS. Deployments create login
--    roles that are members of these.
-- 3. Objects are owned by migrator, so FORCE applies to the owner and to the SECURITY DEFINER functions it owns.
-- 4. Defense in depth: composite foreign keys make a line, balance or reservation unable to point at another tenant's account.
--
-- The worker's cross-tenant policy on outbox and inbox (ADR-005 #4) ships with those tables.

-- ---------------------------------------------------------------- roles
do $$
declare r text;
begin
  foreach r in array array['migrator', 'app_rw', 'worker', 'readonly'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin nosuperuser nobypassrls nocreatedb nocreaterole noinherit', r);
    end if;
  end loop;
end $$;

-- ------------------------------------------- tenant column on balances
-- account_balances had no tenant_id, so row-level security could not see which tenant a balance belongs to.
alter table accounts add unique (id, tenant_id);
alter table account_balances add column tenant_id uuid;
update account_balances b set tenant_id = a.tenant_id from accounts a where a.id = b.account_id;
alter table account_balances alter column tenant_id set not null;
alter table account_balances add foreign key (account_id, tenant_id) references accounts (id, tenant_id);

create or replace function accounts_create_balance() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into account_balances (account_id, tenant_id, non_negative) values (new.id, new.tenant_id, new.non_negative);
  return new;
end $$;

-- ----------------------- cross-tenant references are impossible at the schema level
alter table journal_lines add foreign key (account_id, tenant_id) references accounts (id, tenant_id);
alter table reservations add foreign key (available_account, tenant_id) references accounts (id, tenant_id);
alter table reservations add foreign key (reserved_account, tenant_id) references accounts (id, tenant_id);
alter table reservations add foreign key (hold_entry_id, tenant_id) references journal_entries (id, tenant_id);

-- --------------------------------------------------------------- policies
-- NULL (no tenant declared) makes every comparison NULL, so nothing matches: fail closed.
create function app_tenant() returns uuid language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

do $$
declare t text;
begin
  foreach t in array array['accounts', 'account_balances', 'journal_entries', 'journal_lines', 'reservations'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant()) with check (tenant_id = app_tenant())', t);
  end loop;
end $$;

alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_isolation on tenants using (id = app_tenant()) with check (id = app_tenant());

-- -------------------------------------------------------------- ownership
-- Objects belong to migrator. Because FORCE is on, the owner is subject to the policies too, and so are the SECURITY DEFINER
-- functions it owns. (A superuser ignores all of this, which is why the application must never connect as one.)
do $$
declare t text; f record;
begin
  foreach t in array array['tenants', 'accounts', 'account_balances', 'journal_entries', 'journal_lines', 'reservations'] loop
    execute format('alter table %I owner to migrator', t);
  end loop;
  foreach t in array array['account_kind', 'entry_side', 'evidence', 'reservation_status'] loop
    execute format('alter type %I owner to migrator', t);
  end loop;
  for f in
    select p.oid::regprocedure::text as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prokind = 'f'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')  -- skip extension functions
  loop
    execute format('alter function %s owner to migrator', f.sig);
  end loop;
end $$;

grant usage, create on schema public to migrator;

-- ----------------------------------------------------------------- grants
grant usage on schema public to app_rw, worker, readonly;

-- Reads are narrowed to the declared tenant by the policies above.
grant select on tenants, accounts, account_balances, journal_entries, journal_lines, reservations to app_rw, worker, readonly;

-- Creating an account is an application action. Everything else on the ledger goes through the functions below.
grant insert on accounts to app_rw;

grant execute on function post_entry(uuid, text, text, evidence, jsonb, uuid) to app_rw, worker;
grant execute on function reverse_entry(uuid, uuid, text, text) to app_rw, worker;
grant execute on function reserve_funds(uuid, text, uuid, uuid, numeric, evidence, timestamptz) to app_rw, worker;
grant execute on function settle_reservation(uuid, uuid, text, reservation_status, uuid) to app_rw, worker;
grant execute on function verify_balances(uuid) to app_rw, worker, readonly;
