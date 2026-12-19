# edge-payments

An intelligent payment orchestration platform unifying traditional payment rails, stablecoin settlement, embedded wallets, treasury operations, and governed agentic commerce powered by Edge Protocol.

> Not affiliated with or endorsed by any provider named. Sandbox and test environments only. No real funds ever move.

**Status: early and under active construction.** The foundation is built and tested; no provider is integrated yet. This page says plainly what is real.

## What exists today

| Area | State | Evidence |
|---|---|---|
| Exact money types (no floats) | Built, tested | `mock` |
| Double-entry ledger in Postgres (balanced entries, append-only, idempotent, non-negative wallets, reservations) | Built, tested against real Postgres in CI | `mock` |
| Row-level tenant isolation and least-privilege roles (forced RLS, four database roles, cross-tenant tests) | Built, tested against real Postgres in CI | `mock` |
| Walkthrough runner that explains each money flow step by step | Built | `mock` |
| Payment orchestrator, outbox, mock provider | Next | n/a |
| Stripe, Plaid, Zero Hash adapters | Planned, not started | n/a |
| Agent governance with Edge Protocol | Planned, last | n/a |

**Evidence levels:** `mock` (simulated provider, nothing external called), `simulated` (built from public docs, contract-tested), `sandbox` (a provider's test environment), `testnet` (a public test chain). A label always matches what actually ran.

## Try it

Requires Node 24, Docker and pnpm.

```bash
pnpm install
pnpm db:up                        # local Postgres 16
pnpm test                         # includes the ledger tests against real Postgres
pnpm walkthrough                  # a USD 100 card top-up, tenant isolation, plus flows that fail on purpose
pnpm walkthrough card-top-up --calls   # also show each function call and what came back
```

## Learn the flows

- [A USD 100 card top-up, end to end](docs/learning/01-card-top-up.md): parties, money movement, entries, failure scenarios, checkpoint questions.
- [Accounting policy](docs/flows/accounting-policy.md): the chart of accounts and worked flows.
- [Architecture decisions](docs/adr): why the ledger, tenancy and async design look the way they do.

## Contributing and license

Contribution guidelines and a license will be added before the first release. See [AGENTS.md](AGENTS.md) for the commands and the rules the codebase holds itself to.
