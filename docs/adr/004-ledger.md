# ADR-004: Double-entry ledger with database-enforced invariants

**Status:** Accepted (direction approved by Liz, 2026-12-19; her own-words decision below is still to be written). **Date:** 2026-12-19. **Unblocks:** EP-02 (ledger). Read with [accounting policy](../flows/accounting-policy.md).

## Context

The ledger is the book of record for what we owe and are owed. Money bugs here are the most expensive kind: duplicated postings, unbalanced entries, overspent balances under concurrency, and silent edits. Application code alone can't guarantee these, because any code path (or a future contributor) can bypass it. Tokens with 18 decimals also overflow a 64-bit integer after about 9.22 tokens.

## Options considered

| Option | For | Against |
|---|---|---|
| A. Application-only invariants (TypeScript checks, normal tables) | Simple | Any bypass breaks the book; concurrency races |
| B. **Database-enforced invariants** (constraints, triggers, restricted roles) | The book is safe even if app code is wrong; testable | More SQL; triggers need care |
| C. Hosted ledger service as the book of record | Less to build | A second source of truth; external dependency in mock mode; weaker learning value |

## Decision

Option B. Specifics:

1. **Units.** Amounts are stored as `numeric(78,0)` with `CHECK (units = trunc(units))` (holds the largest 256-bit value), and handled as `BigInt` in code. `bigint` is rejected: it overflows at about 9.22 of an 18-decimal token. The Postgres driver returns `numeric` as a string, so one central parser converts to `BigInt`; `Number` is never used. FX rates are `numeric` with an explicit scale, kept in a separate type from amounts.
2. **Tables (sketch).** `accounts` (tenant, asset, type, `non_negative`), `journal_entries` (tenant, `idempotency_key`, reference, `evidence`, `reverses_entry_id`, posted_at), `journal_lines` (entry, account, asset, side, `units > 0`). Unique `(tenant_id, idempotency_key)` on entries, so a retried post is a no-op that returns the original.
3. **Balanced per asset.** A deferred constraint trigger runs at commit and rejects any entry with fewer than two lines or where debits differ from credits for any asset.
4. **Append-only.** Application roles have no `UPDATE` or `DELETE` on `journal_*`; additionally a trigger raises on any `UPDATE`/`DELETE` so even the table owner can't edit history. Corrections are compensating entries (`reverses_entry_id`).
5. **Balances and non-negative accounts.** A `account_balances` row per account is updated in the same transaction as the lines, under a row lock, with `CHECK (balance >= 0)` for accounts flagged `non_negative`. Lines remain the source of truth; a verification query asserts `balances = sum(lines)` and runs in tests and as an operational check.
6. **Available / reserved / pending are separate accounts**, not a flag on a balance.
7. **Reservations: the ledger is the source of truth.** A hold is a balanced entry `wallet:available → wallet:reserved`. The `reservations` row is a state index (status, expiry, the hold entry id); it stores no independent amount. A deferred constraint asserts the reserved account balance equals the sum of held reservations, so the two cannot disagree. (Policy budgets that are not ledger money use separate row-locked bucket rows, covered in the authorization ADR.)
8. **Posting API.** One function (`post_entry`) is the only write path for the app role; it validates, enforces idempotency and returns the entry.

## Consequences

- Positive: the invariants hold under bugs, retries and races; they are demonstrable with failing-on-purpose tests.
- Cost: more SQL and migration discipline; trigger performance is fine at this scale. Single-writer rule for migrations applies.
- Risk: the reservation agreement constraint is the most intricate piece; it gets its own property tests.

## Implementation notes (from the first build)

- **Constraint checks run as the owner.** Deferred constraint triggers fire at COMMIT in the committing role's context. A restricted role that may only call `post_entry` would be denied reading the lines it just wrote, so the trigger functions and the checks they call are `SECURITY DEFINER` with a fixed `search_path`, and `EXECUTE` is revoked from `PUBLIC` so they cannot be called directly. A failing test found this, not a review.
- **Silent rounding is closed off.** `'5.5'::numeric(78,0)` rounds to 6, so `post_entry` rejects any units that are not a plain positive base-10 integer string before casting.
- **Idempotency distinguishes replay from reuse.** Each entry stores a hash of its canonical payload: the same key and payload returns the original entry; the same key with a different payload is an error.
- **Lock order.** Balance rows are updated in ascending account id order, so opposite-direction postings on the same accounts cannot deadlock (tested with 40 concurrent postings).
- **Reserved pools.** An account flagged `is_reserved_pool` can only change through `reserve_funds` / `settle_reservation`: a direct posting into it breaks the agreement constraint at commit and is rejected.

## Known limits (also listed in `docs/security/production-gaps.md`)

- **Hot accounts serialize.** A shared account such as a provider receivable is updated by every payment, and each update takes a row lock, so those payments queue. Fine for a reference app; a production ledger would shard such accounts or batch postings.
- **Superusers can bypass the guarantees.** A database superuser can disable triggers or change grants. These invariants protect against application bugs and ordinary roles, not against someone with full administrative access. The application never connects as a superuser.

## Validating tests (all against real Postgres)

- An unbalanced entry is rejected; a one-line entry is rejected; a mixed-asset entry that balances only by number is rejected.
- Duplicate `idempotency_key` returns the original entry and posts nothing new.
- `UPDATE`/`DELETE` on posted lines fails for every role, including the owner.
- An 18-decimal amount above 9.22 tokens round-trips exactly.
- 20 concurrent reserves against a balance that fits 5 succeed exactly 5 times; balances never go negative.
- Reserved account balance equals the sum of held reservations after random sequences of hold, release and consume.
- Reversal restores balances and keeps both entries visible.

## Decision (Liz, in her own words)

_To be written after review._
