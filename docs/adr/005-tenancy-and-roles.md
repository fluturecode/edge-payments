# ADR-005: Row-level tenant isolation and least-privilege database roles

**Status:** Accepted (direction approved by Liz, 2026-12-19; her own-words decision below is still to be written). **Date:** 2026-12-19. **Unblocks:** EP-02 (ledger).

## Context

Every record belongs to a tenant. An application-level `WHERE tenant_id = ...` is easy to forget in one query and is invisible to review. A cross-tenant leak in a payments system is a serious failure, and "we always remembered the filter" is not evidence. We also need a worker that processes the outbox for all tenants without being able to read everything.

## Options considered

| Option | For | Against |
|---|---|---|
| A. App-layer filters only | Simple | One missed filter leaks data; not testable as a property |
| B. **Postgres RLS with `FORCE`, a per-transaction tenant setting, separate roles** | Enforced by the database; testable; demonstrable | More setup; every query path must set the tenant |
| C. Schema or database per tenant | Strong isolation | Operational cost; poor fit for a reference app and the hosted demo |

## Decision

Option B.

1. **RLS on every tenant table** with `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` **and `FORCE ROW LEVEL SECURITY`**, so policies also apply to the table owner.
2. **Tenant context per transaction:** `SELECT set_config('app.tenant_id', $1, true)` (the `SET LOCAL` equivalent, scoped to the transaction). Policies use `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`. If the setting is missing, the comparison is `NULL` and **no rows are visible or writable** (fail closed).
3. **Roles:**

| Role | Purpose | Notable limits |
|---|---|---|
| `migrator` | Runs migrations | Not used at runtime |
| `app_rw` | API requests | No DDL; no `UPDATE`/`DELETE` on `journal_*`; writes ledger only via `post_entry`; tenant policies apply |
| `worker` | Async worker | Cross-tenant access **only** on `outbox` and `inbox` (below); tenant policies elsewhere; no direct DML on `journal_*` |
| `readonly` | Reporting and the copilot's data access | `SELECT` only; tenant policies apply |

4. **Cross-tenant worker claim (explicit design).** The `outbox` and `inbox` tables get an extra policy for the `worker` role only: `CREATE POLICY worker_claim ON outbox TO worker USING (true) WITH CHECK (true)`. The worker claims rows with `FOR UPDATE SKIP LOCKED` and a lease (ADR-003). After claiming, it opens a tenant-scoped transaction (`set_config('app.tenant_id', row.tenant_id, true)`) to do the work. No role has `BYPASSRLS` and no `SECURITY DEFINER` function is needed. Outbox rows carry ids and a payload reference, not sensitive data. A compromised worker could set any tenant ID; that is inherent to a multi-tenant worker and is mitigated by its narrow table privileges and by the audit log.
5. **Tests are a suite, not a spot check:** for every tenant table and every role, attempt cross-tenant read, insert, update and delete, and a missing-tenant-setting access, and assert zero rows or an error.

## Consequences

- Positive: isolation is a database property; reviewers can read the policies; the hosted demo can safely give each visitor an isolated tenant.
- Cost: a request helper must always open a transaction and set the tenant; connection pooling must be transaction-scoped (no session-level tenant setting).
- Risk: a policy typo silently weakens isolation, which is why the cross-tenant suite runs on every change to a migration.
- **Superusers and `BYPASSRLS` roles ignore these walls.** The application must never connect as a superuser or as a role with `BYPASSRLS`; a startup check refuses to run if the connected role has either attribute.

## Implementation notes (from the first build)

- **Objects are owned by `migrator`, not by whoever ran the migration.** With `FORCE`, the owner is restricted by the policies, and so are the `SECURITY DEFINER` posting functions it owns. That keeps the guarantee true inside `post_entry`, not just around it. (A superuser still ignores all of it.)
- **Roles are `NOLOGIN` groups.** Deployments create login roles that are members of them. A test asserts none of the four can log in, be superuser, or bypass row-level security.
- **`account_balances` gained a `tenant_id`** so a policy can see which tenant a balance belongs to.
- **Defense in depth beyond policies:** composite foreign keys mean a line, a balance or a reservation cannot reference another tenant's account even through raw SQL.
- **Commit-time checks run under row-level security too**, so a raw write must declare its tenant or the balance check sees nothing and fails closed. Real traffic always declares one.
- **The worker's cross-tenant claim (decision 4) is built** in migration 003, with three tightenings of the sketch above. The `worker_claim` policies cover `SELECT` and `UPDATE` only (not `INSERT`), so the worker can never create a row for a tenant it has not declared. Column-level grants let it change only lease bookkeeping, so it cannot rewrite a row's tenant, kind or payload. And the unique key on `inbox` includes the tenant, because a unique index ignores row-level security and would otherwise reveal that another tenant had received an event id. Tests: with no tenant declared the worker sees both tenants' `outbox` and `inbox` rows and zero rows of `legs`, `leg_status_log`, `accounts`, `account_balances`, `journal_entries`, `journal_lines` and `reservations`; no other role sees across tenants.
- **`leg_status_log` has an insert-only policy for `migrator`.** Its rows are written by a `SECURITY DEFINER` trigger that runs as the owner, which `FORCE` restricts like anyone else. The policy lets that one trigger write history for the leg it has just updated, and nothing more.
- **The suite was mutation-tested:** removing `FORCE` from one table, loosening a policy's `WITH CHECK`, and granting a role direct `INSERT` on `journal_lines` each made the suite fail.

## Validating tests

- Every tenant table: role `app_rw` with tenant A cannot see, insert, update or delete tenant B rows.
- No tenant setting: zero rows visible, writes rejected.
- Worker can claim outbox rows across tenants but cannot read `journal_lines` or `accounts` without a tenant setting.
- `FORCE` is on: the table owner is also restricted.
- `post_entry` is the only way `app_rw` can change the ledger.

## Decision (Liz, in her own words)

_To be written after review._
