# ADR-008: Provider contracts and evidence labels

**Status:** Draft v0.1. Not frozen: the plan freezes the provider contract after a source review of the Edge SDK. **Date:** 2026-12-19.
Not affiliated with or endorsed by any provider named in this repository.

## Context

Every provider (a card processor, a bank-connectivity service, a ramp) behaves differently, but the orchestrator must treat them the same way: send a request, learn the outcome, and survive the cases where the outcome is unclear. The contract is also where honesty lives: a record must say what actually produced it.

## Options considered

| Option | For | Against |
|---|---|---|
| A. Orchestrator calls each provider's SDK directly | Fastest first demo | Provider details leak into core code; mock mode needs conditionals everywhere; ambiguity handling gets re-invented per provider |
| B. **One small adapter interface; adapters translate, the orchestrator decides** | One state machine and one ambiguity policy for all providers; a mock is just another adapter; adapters cannot touch the ledger | The interface must be designed carefully, and changing it later touches every adapter |
| C. A generic "integration platform" with configurable mappings | Flexible | A second product to build and debug; hides behavior that this repo exists to show |

## Decision

Option B. An adapter (`packages/provider-contracts`) has six members: `capability()`, `healthCheck()`, `submit()`, `lookup()`, `verifyWebhook()` and `mapEvent()`.

- **`submit` never throws on ambiguity.** It returns `accepted`, `rejected` (with `safeToRetry`) or `unknown`. A timeout, a dropped connection or a 5xx after sending is `unknown`, because throwing would invite a caller to retry blindly (invariant 5). `safeToRetry` is true only when the provider's answer proves it did nothing.
- **`lookup` returns `found`, `not_found` or `unavailable`.** `not_found` is inconclusive, never "failed" (ADR-003).
- **`verifyWebhook` checks the signature over the raw bytes before anything is parsed,** and returns a verified event or a rejection reason. Only verified events reach the inbox.
- **The provider reports only its own statuses** (`SUBMITTED`, `PENDING`, `SETTLED`, `FAILED`, `RETURNED`, `CANCELED`). `PLANNED`, `SUBMITTING`, `UNKNOWN` and `EXCEPTION` are ours.
- **Evidence labels** are `mock`, `simulated`, `sandbox` or `testnet`. There is deliberately no `live`: production endpoints are rejected. An adapter declares its label; the orchestrator takes the label from the adapter that will actually run, never from the caller, and refuses to run a leg labelled one way on an adapter that provides another.
- **Closed error set** for the orchestrator's own refusals (`UnsupportedRail`, `InsufficientFunds`, `UncertainOutcome`, `EnvironmentRejected`, and so on); messages never carry secrets or personal data.
- **Adapters import only `domain` and the contracts.** The boundary checker (ADR-001) forbids them from reaching the ledger, orchestration or apps.

`simulated` means built from public documentation and contract-tested, never claiming access to the provider.

## Consequences

- Positive: a new provider is one adapter plus tests; the mock provider exercises the same code path as a real one, including its failures.
- Cost: draft v0.1 will change once a real adapter exists. Until the freeze, changes are made by a versioned pull request.
- Not built yet: quotes, directions and asset capabilities beyond leg kinds, a `RampProvider`/`QuoteProvider` split.

## Validating tests

- A mock adapter times out after accepting: the leg ends `UNKNOWN`, a lookup resolves it, the provider received one request.
- A leg labelled `sandbox` is refused by an adapter that provides `mock`; nothing is sent and funds return.
- A tampered or stale webhook is refused before anything is stored.
- The boundary checker fails a fixture where an adapter imports the ledger.

## Decision (Liz, in her own words)

_To be written after review._
