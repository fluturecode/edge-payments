# ADR-001: Monorepo with enforced package boundaries

**Status:** Accepted (direction approved by Liz, 2026-12-19; her own-words decision below is still to be written). **Date:** 2026-12-19.

## Context

The platform has a ledger, an orchestrator, an authorization gateway, many provider adapters, an API, a worker and a dashboard. Contributors and coding agents will work on different parts at the same time. Without enforced boundaries, provider code ends up importing ledger internals, the ledger ends up importing web frameworks, and nobody can change one part safely.

## Options considered

| Option | For | Against |
|---|---|---|
| A. One package, folders only | Simplest | Boundaries are a convention that erodes |
| B. **pnpm workspaces + Turborepo, one package per bounded area, boundaries checked in CI** | Real dependency edges; cached builds; independent tests | More config |
| C. Separate repositories per area | Hard isolation | Versioning overhead; poor fit for a reference app people clone and run |

## Decision

Option B. The stack (TypeScript, pnpm workspaces, Turborepo) is already chosen.

**Allowed dependency direction (arrows mean "may import"):**

```
apps/*  ->  packages/orchestration, policy, ledger, reconciliation, providers/*, edge-adapter
orchestration -> ledger, policy, provider-contracts, domain
ledger, policy, reconciliation -> domain
providers/* -> provider-contracts, domain          (never ledger, orchestration or apps)
provider-contracts -> domain
domain -> (zod only; no I/O, no framework, no database)
```

Rules: `domain` is pure types, money and canonicalization code. Provider adapters never touch the ledger; they translate between a provider and the canonical contract, and the orchestrator decides what to post. Only `edge-adapter` may import `@edge-protocol/sdk`. No package outside `apps/*` imports Fastify or Next.js.

**Enforcement:** an in-repo checker (`tools/boundaries/check.ts`, run by `pnpm check:boundaries` and in CI) parses every import with the TypeScript compiler API and fails the build on any forbidden import or circular dependency. We first planned to use `dependency-cruiser`, but one of its transitive dependencies is blocked by the package registry used here, so the checker is built on the TypeScript compiler API we already depend on instead. It adds no packages. Every provider package is created by its own ticket, not scaffolded empty.

## Consequences

- Positive: a provider can be built and reviewed in isolation (important for parallel work); the ledger and domain stay small and auditable; contract changes are visible as changes to `provider-contracts`/`domain`.
- Cost: more `package.json` files and a rules file to maintain.
- Shared contracts (`domain`, `provider-contracts`), migrations and state machines have a single writer at a time.

## Validating tests

- A deliberately forbidden import (for example a provider importing `ledger`) makes the boundary check fail; this is a committed negative test fixture.
- `pnpm -r build` and `pnpm -r test` run from a clean checkout with no credentials.

## Decision (Liz, in her own words)

_To be written after review._
