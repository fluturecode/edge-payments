# Agent and contributor guide

Edge Payments is an open-source reference platform for payment orchestration: traditional rails, stablecoins, embedded wallets, treasury operations and governed agentic commerce. Sandbox and test environments only. No real funds ever move.

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Install dependencies (pnpm is pinned in `package.json`) |
| `pnpm db:up` / `pnpm db:down` | Start / remove the local Postgres 16 container (needs Docker) |
| `pnpm test` | Unit tests plus ledger tests against real Postgres. Set `EDGE_TEST_DATABASE_URL` to use another database |
| `pnpm typecheck` | Strict TypeScript across packages |
| `pnpm check:boundaries` | Enforce package import rules from ADR-001 |
| `pnpm check:private` | Secret scan and guard against committing local-only files |
| `pnpm walkthrough [scenario] [--calls]` | Run money flows against a real database and explain each step; `--list` lists scenarios |

## Layout

- `packages/domain`: pure types. Assets, exact amounts. No I/O, no framework.
- `packages/ledger`: the double-entry ledger. Hand-written SQL migrations in `migrations/`, a thin TypeScript client, tests against real Postgres.
- `tools/`: the boundary checker and the walkthrough runner. Not product code.
- `docs/adr`: architecture decisions. `docs/flows`: accounting policy. `docs/learning`: one note per flow.

## Invariants (do not weaken; each has a test)

1. **Money is exact.** Integer atomic units, `BigInt` in code, `numeric(78,0)` in the database. Never a float, never `Number`. Amounts are base-10 strings on the wire and in fingerprints.
2. **The database enforces the book.** Balanced entries per asset, append-only history, non-negative wallets, one write path (`post_entry`). Application code is not trusted to keep these true.
3. **Idempotency everywhere.** A retry returns the original result; the same key with a different request is an error.
4. **Tenant isolation is row-level security**, forced on every tenant table, with least-privilege roles. The app must never connect as a superuser or a `BYPASSRLS` role.
5. **Ambiguous outcomes are never blindly resubmitted.** Look up the same provider's status; escalate to an exception.
6. **An LLM never authorizes money movement.** Authorization is deterministic.
7. **Mock is the default.** Sandbox or testnet is explicit opt-in; production endpoints are rejected. Every record carries an evidence label: `mock`, `simulated`, `sandbox` or `testnet`, and it must match what actually ran.
8. **Synthetic data only. No secrets** in source, logs, prompts, fixtures or screenshots.

## Working rules

- Migrations are append-only: add a new numbered file; never edit one that has merged.
- One writer at a time for migrations, shared contracts and state machines.
- Test against real Postgres, not mocks. New behavior needs a failing-on-purpose test as well as a happy path.
- Significant decisions get an ADR with options, trade-offs and a validating test. The "Decision (in your own words)" section of each ADR is for the maintainer to write, not for an agent.
- Work on a branch and open a pull request. Keep at most two open for review at once. CI must pass.
- Provider facts in docs come from the provider's public documentation. Mark anything unverified as such. Name providers only to describe an integration; claim no endorsement or certification.
- TypeScript runs natively on Node 24 (type stripping): use `.ts` import extensions, and avoid enums and parameter properties. Tests use `node:test`.
