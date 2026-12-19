# Learning module 2: a USD 25 payout, and what to do when the answer is "I don't know"

**Read time:** about 15 minutes. **Prerequisite:** [module 1](01-card-top-up.md). **All amounts are synthetic, and the provider here is the scripted mock.**
Companion to [ADR-003](../adr/003-async-outbox-inbox.md), [ADR-008](../adr/008-provider-contracts-and-evidence.md) and [ADR-009](../adr/009-provider-idempotency.md).

> **How to read the provider details.** The ambiguity cases below are general to any payment provider. Specific idempotency rules for named providers are in ADR-009, checked against public documentation and marked where they were not. Not affiliated with or endorsed by any provider named.

## 1. The problem

A customer asks to pay USD 25 out of their wallet to their bank. Sending it means calling a system we do not control. Three things go wrong in real life:

1. **We crash after the provider accepted the request** but before we wrote that down.
2. **The call times out.** The provider may or may not have acted.
3. **The provider's notification arrives twice, or out of order.**

If we retry a payment that already went through, we pay twice. If we mark it failed when it went through, the customer's money is gone and our books are wrong.

## 2. The parties and where each appears in our code

| Party | Role | In this repo |
|---|---|---|
| **Customer** | Owns the wallet, asks for the payout | `startPayout` (request path, runs as the restricted `app_rw` role) |
| **Provider** (a payment processor or bank-connectivity service in real life) | Moves the money, answers `submit` and `lookup`, sends webhooks | An adapter behind the contract in `packages/provider-contracts`; here the mock in `packages/providers/mock` |
| **Worker** | Does the slow, risky call later, off the request path | `packages/orchestration` (`worker.ts`, `handlers.ts`), runs as the restricted `worker` role |
| **Ledger** | Records who owes whom; the database enforces that it balances | `packages/ledger` |
| **A human** | Decides what a machine must not guess | The `EXCEPTION` state |

## 3. The happy path

1. **Request.** In one transaction: hold USD 25 (spendable to on-hold), create the intent and a leg, and write an **outbox** row that says "a provider call is owed". The provider is not contacted yet.
2. **Worker.** Claims the outbox row with a lease, marks the leg `SUBMITTING` and commits that, **then** calls the provider with no database transaction open.
3. **Accepted.** The leg moves to `SUBMITTED`; the hold becomes "in flight".
4. **Webhook.** The provider says it settled. The signature is checked on the exact bytes received, the event is stored once in the **inbox**, and a worker applies it: leg `SETTLED`, books updated.

Why the outbox: "hold the funds" and "a call is owed" commit together or not at all, so there is never a hold with no call, or a call with no hold.
Why mark `SUBMITTING` *before* calling: if we die mid-call, that marker is the evidence that we may have sent it.

## 4. When the answer is unclear

| What happened | What we know | What we do |
|---|---|---|
| Provider says no (final) | It did nothing | Leg `FAILED`, the hold is released |
| Provider proves it never received the request (for example, connection refused) | It did nothing | Retry with the **same** idempotency key, with backoff |
| Timeout, dropped connection, or we crashed mid-call | **Nothing** | Leg `UNKNOWN`. **Do not resend.** Look it up |
| Lookup finds the payment | The truth | Apply it (`SETTLED`, `FAILED`...) |
| Lookup finds nothing, or the provider is unreachable | Still nothing: it may just not be visible yet | Count it, try again later |
| Three inconclusive lookups (configurable) | Still nothing | `EXCEPTION`: a human decides. Funds stay exactly where they are |

Two rules sit under the table: look up the **same** provider, by **our** reference; and never fail over to a different provider, because the first one may already have paid. This is invariant 5.

## 5. Webhooks: duplicates and order

- **Duplicate:** the inbox has a unique key on tenant, provider, account and event id, so a repeat stores nothing. Ledger postings are also keyed on the leg, so the same fact under a new event id still posts once.
- **Out of order:** statuses have a rank. A late "pending" after "settled" is old news and is ignored. An event that arrives before the leg has recorded its own submit outcome is **parked** and retried shortly, not dropped. An event that contradicts a final state goes to a human.
- **Forged:** a signature that does not match is refused before anything is stored.

## 6. Try it yourself

```bash
pnpm db:up
pnpm walkthrough payout            # the happy path, step by step
pnpm walkthrough payout-timeout    # accepted, answer lost, found by lookup, paid once
pnpm walkthrough payout-crash      # the worker dies mid-call; the next one recovers
pnpm walkthrough payout-exception  # lookups never answer; a human is asked
pnpm walkthrough webhook-chaos     # duplicates, wrong order, a forgery
pnpm walkthrough payout --calls    # also show the calls behind each step
```

The evidence label on every scenario is `mock`: the provider is scripted, nothing external is called, and the ledger, database and worker are real.

## 7. Not built yet

Returns after settlement (a reported return currently goes to `EXCEPTION`), the provider's own payout to the platform's bank, reconciliation, a long-running worker process, and mapping a provider account to a tenant (the gateway's job).

## 8. Checkpoint (answer from memory, then open the key)

1. Why is the outbox row written in the same transaction as the hold?
2. Why is the leg marked `SUBMITTING` and committed *before* the provider is called?
3. A call times out. Why must we not simply send it again?
4. A lookup says "not found". Why is that not the same as "it failed"?
5. A "pending" webhook arrives after "settled". What happens, and why?

<details>
<summary>Answer key</summary>

1. So they commit together or not at all: no hold without a pending call, and no call without a hold.
2. If the process dies during the call, the committed `SUBMITTING` marker is the only evidence that the request may have been sent. The next worker reads it as "unknown" and looks it up.
3. The provider may already have acted, and a resend could pay twice. Provider idempotency keys also expire, so the key alone is not a guarantee.
4. The payment may exist but not be visible yet. "Not found" is inconclusive; only a provider's own answer settles it. After the configured number of inconclusive tries the leg goes to `EXCEPTION` for a human.
5. It is recognised as older news (lower rank than the leg's current state) and ignored. The leg already knows better, and moving it backwards would be an illegal transition.

</details>
