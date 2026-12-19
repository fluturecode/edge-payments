# ADR-013: Pluggable IdentityProvider with a mock provider for clone-and-run

**Status:** Accepted (direction approved by Liz, 2026-12-19; her own-words decision below is still to be written). **Date:** 2026-12-19.

## Context

The platform has human operators, approvers, analysts and AI agents, each with different permissions. Anyone must also be able to clone the repo and run everything with no third-party account. Backend code must never trust identity claims from the browser alone.

## Options considered

| Option | For | Against |
|---|---|---|
| A. Hard-wire one auth vendor | Realistic | Breaks clone-and-run; couples the app to a vendor |
| B. **`IdentityProvider` interface; mock provider for dev/demo; real providers as adapters** | Runs offline; vendor-neutral; testable | We must make sure the mock can never run where it shouldn't |
| C. Home-grown passwords | None needed | Security burden with no demo value |

## Decision

Option B.

- `IdentityProvider` verifies a credential on the server and returns a principal: `{ tenantId, subject, roles }`. Verification always happens in the API, using the provider's official verification method.
- **Roles:** `operator`, `approver`, `analyst`, `agent`. Maker-checker means the approver must differ from the requester (also enforced in the database, ADR-006).
- **Mock provider:** seeded synthetic users and roles, signed local tokens. It is **enabled only in `mock` mode**; the environment guard (ADR-007) refuses to start with it in `sandbox` or `testnet`. The hosted demo gives each visitor an isolated synthetic tenant.
- **Agents** authenticate with scoped, revocable, short-lived API tokens. An agent token can call agent endpoints only and can never carry operator or approver roles.
- Real providers (for example an embedded-wallet vendor's JWT verification) are added as adapters later, each documented with what is verified and how.

## Consequences

- Positive: the repo runs with zero accounts; real identity can be added without touching business code; role checks are uniform.
- Cost: the mock provider is a security-sensitive shortcut, so its guard rails are tested.

## Validating tests

- Tampered, expired, wrong-audience and wrong-tenant tokens are rejected.
- Mock provider refuses to initialize in `sandbox`/`testnet` mode.
- An agent token cannot reach operator or approver endpoints.
- A requester cannot approve their own request.

## Decision (Liz, in her own words)

_To be written after review._
