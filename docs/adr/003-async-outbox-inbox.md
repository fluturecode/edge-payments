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

## Implementation notes (from the first build)

What was built for the outbox, inbox and leg state machine, and where it differs from the sketch above.

- **One fixed idempotency key per leg, reused by every retry.** A "new attempt" for a known-safe retry reuses the same key, because that is exactly what makes a retry safe. The key is derived from the leg id; the adapter maps it to the provider's own scheme and length limits (ADR-009). The outbox row counts how many times it has been *claimed*; that count is separate from the key.
- **The leg state machine lives in the database.** `leg_transitions` lists the legal moves; a trigger refuses any other, and another trigger writes every change to an append-only `leg_status_log`. A test enumerates all 100 `(from, to)` pairs against a hand-written specification, and a second test pins the database table to the TypeScript copy.
- **A leg found in `SUBMITTING` at claim time is treated as ambiguous.** It means an earlier attempt began and never recorded a result, so it moves to `UNKNOWN` and is looked up, not resubmitted.
- **Leases are fenced.** Every claim issues a fresh token. Only the holder of the current token can finish, retry or give up a row, so a worker that was too slow (its lease expired and another worker took over) gets `false`, and its transaction is rolled back rather than acted on. Tested with a worker that outlives its lease.
- **The worker's work and the row's completion commit together.** Claiming commits first (so the lease is visible). The handler then runs in a transaction scoped to the row's tenant, and the row is finished in that same transaction: if the handler throws, none of its writes survive.
- **Poison rows are bounded.** After `maxAttempts` claims a row is marked `DEAD` without calling the handler again, and an `onDead` hook runs in the same transaction so related state (for example the leg) can be moved to `EXCEPTION`.
- **All time is injected.** Lease expiry, backoff and "not before" use a `Clock`, never the database's `now()`, so tests and the mock-mode walkthrough can move time without sleeping. In production, workers on different machines must have reasonably synchronized clocks; a lease much longer than the expected skew keeps this safe.
- **Out-of-order events: built, and it differs from the sketch.** Rather than depend on a per-object version number (many providers do not send one), each leg status has a rank (`SUBMITTED` < `PENDING` < `SETTLED` < terminal states). An event that would move a leg backwards is recorded as stale and ignored. An event that arrives before the leg has recorded its own submit outcome (`PLANNED` or `SUBMITTING`) is parked: the inbox row is retried later instead of dropped. An event that contradicts a terminal state (for example `FAILED` after `SETTLED`) goes to a human, not into the books.
- **Provider calls are staged, not wrapped in a transaction.** The handler commits the `SUBMITTING` marker first, calls the provider with no database transaction open, then records the outcome in a second transaction. If the process dies in between, the next worker finds `SUBMITTING`, treats it as `UNKNOWN`, and looks it up on the same provider. Inbox events are the opposite: their effects and completion commit together.
- **Ambiguity is bounded, not hopeful.** A lookup that finds nothing, or cannot reach the provider, is inconclusive. After the configured number (default 3) of inconclusive lookups the leg is `EXCEPTION`, the funds stay where they are, and nothing is resubmitted. Not-found never means "failed".
- **No failover.** An adapter is chosen by the leg's own provider name. A provider that is down is retried with backoff; when retries run out the leg is canceled and funds return. A second registered provider is never called (tested).
- **The evidence label is checked at run time.** A leg labelled `sandbox` is refused by an adapter that provides `mock`; nothing is sent and the funds return.

## Validating tests

- Crash after a mock provider accepts but before local commit: leg ends `UNKNOWN`, lookup resolves it, the provider received one logical request.
- Worker dies mid-claim: lease expires, another worker completes the row, no double dispatch.
- Same webhook delivered twice: one state change, one ledger posting.
- Events delivered out of order: final state is correct.
- N inconclusive lookups: leg becomes `EXCEPTION`; nothing is resubmitted.
- A provider-unavailable error never triggers failover to another provider.

## Decision (Liz, in her own words)

_To be written after review._
