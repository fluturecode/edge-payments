# ADR-003: Transactional outbox, idempotent inbox, and ambiguous outcomes

**Status:** Accepted (direction approved by Liz, 2026-12-19; her own-words decision below is still to be written). **Date:** 2026-12-19.

## Context

Sending a payment to a provider is a call to a system we don't control. Three things go wrong in practice: our process crashes after the provider accepted the request but before we recorded it; the provider's webhook arrives twice or out of order; a call times out and we don't know whether it worked. Blindly retrying a timed-out payment can pay twice; blindly failing it can lose a payment that actually went through.

## Options considered

| Option | For | Against |
|---|---|---|
| A. Call the provider inside the request handler | Simple | A crash or timeout leaves state unknowable; no retry story |
| B. Redis/BullMQ queue | Common | A second datastore that can disagree with Postgres; enqueue and commit are not atomic |
| C. **Postgres transactional outbox and inbox** | Enqueue is atomic with the state change; one datastore; easy to inspect and test | We build the worker loop ourselves |

## Decision

Option C.

**Outbox (our decision to call a provider).** In the same transaction that reserves funds and records the execution attempt, we insert an outbox row. A worker claims rows with `FOR UPDATE SKIP LOCKED` and a **lease**; if the worker crashes, the lease expires and another worker retries the row. Every attempt carries a **provider-specific idempotency key** (ADR-009) derived from the attempt, so a retry is safe where the provider supports keys.

**What this does and does not guarantee.** The outbox guarantees *at-least-once handoff* from our database to the worker. It does **not** guarantee exactly-once execution at the provider. Exactly-once *effects* come from provider idempotency keys plus status lookup when the outcome is unclear.

**Ambiguous outcomes.** A call that times out, or a crash after sending, leaves the leg `UNKNOWN`. We then `lookup` the **same provider** by our reference. We never resubmit to a different provider and never resend without an idempotency key. After **N inconclusive lookups** (configurable) the leg moves to a terminal `EXCEPTION` for human review.

**Retries.** Automatic retry with backoff only for errors classified known-safe (for example, the provider confirms the request was never received). Everything else is `UNKNOWN`, not "retry".

**Inbox (provider events).** The webhook endpoint verifies the signature over the raw body, writes the event to the `inbox` with a unique `(provider, account, event_id)` (duplicates are ignored), and returns success quickly. A worker then processes events in order of a per-object version or timestamp; an event that arrives before its predecessor is parked until the gap fills or a poll resolves it. If webhooks go missing, polling reconciles.

## Consequences

- Positive: no lost or double payments from crashes; duplicate and out-of-order events are normal, not errors; everything is queryable in SQL.
- Cost: the worker is real code that needs careful tests; leases and retry classification need tuning.

## Validating tests

- Crash after a mock provider accepts but before local commit: leg ends `UNKNOWN`, lookup resolves it, the provider received one logical request.
- Worker dies mid-claim: lease expires, another worker completes the row, no double dispatch.
- Same webhook delivered twice: one state change, one ledger posting.
- Events delivered out of order: final state is correct.
- N inconclusive lookups: leg becomes `EXCEPTION`; nothing is resubmitted.
- A provider-unavailable error never triggers failover to another provider.

## Decision (Liz, in her own words)

_To be written after review._
