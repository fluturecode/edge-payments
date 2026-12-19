# ADR-009: Provider idempotency and event deduplication

**Status:** Draft. Facts about providers were checked against their public documentation; anything not checked is marked **unverified**. **Date:** 2026-12-19.
Not affiliated with or endorsed by any provider named in this repository.

## Context

A retry is only safe if the provider recognises it as the same request. Providers differ: some accept a client-chosen idempotency key, some key a later step on an earlier identifier, some are undocumented. Keys also expire. Webhooks are delivered more than once and out of order.

## Options considered

| Option | For | Against |
|---|---|---|
| A. One global key format sent to every provider | Simple | Provider limits differ (length, lifetime, where the key goes) |
| B. **One stable key per leg; each adapter maps it to its provider's scheme** | A retry of a leg always carries the same identity; provider quirks stay inside the adapter | A table of per-provider rules to keep current |
| C. A fresh key per attempt | Avoids key expiry questions | A retry looks like a new payment: the exact failure idempotency exists to prevent |

## Decision

Option B.

- **Our key is the leg id,** stable for the life of the leg and reused by every retry. The outbox counts how many times a row was claimed; that count is not part of the key.
- **Where a provider supports a key, the adapter sends it** (mapped to the provider's length and format). The same key with a different request is an error in our code and in the mock, as it is at providers that document it.
- **A key is not a substitute for lookup.** Provider keys expire, so a resend after the window is not protected by the key. Ambiguous legs are therefore resolved by looking up our reference at the same provider, never by resending (invariant 5).
- **Inbound events are deduplicated on `(tenant, provider, account, event id)`** by a unique key in the inbox, so a duplicate stores nothing and causes no second effect. Ledger postings are also idempotent on the leg (for example `payout:{leg}:settle`), so the same fact arriving under a different event id still posts once.
- **Ordering uses state rank, not provider version numbers** (ADR-003).

| Provider | What the public documentation says | Status |
|---|---|---|
| Mock (this repo) | Key replays the first response; same key with different parameters is an error; scriptable timeouts | Ours; tested |
| Stripe | `Idempotency-Key` header, up to 255 characters; keys may be pruned after at least 24 hours; changed parameters on a retry return an error; the first response is replayed, including a 500; saved only once execution begins (docs.stripe.com/api/idempotent_requests) | Verified from docs |
| Plaid (Transfer) | `/transfer/authorization/create` takes an `idempotency_key` (up to 50 characters, valid 48 hours); `/transfer/create` has no key and uses the `authorization_id` as its idempotency identifier (plaid.com/docs/api/products/transfer/initiating-transfers/) | Verified from docs. Sandbox behavior: **unverified** |
| Zero Hash | Idempotency scheme not checked | **Unverified**: confirm from current documentation before the adapter is written |

## Consequences

- Positive: retries are safe where a provider allows it and bounded where it does not; duplicates are boring.
- Cost: each adapter carries a small mapping and tests for its provider's limits; these must be re-verified when a provider changes.
- Risk: a provider with no idempotency support leaves only lookup-by-reference as protection, so its adapter must be able to find a payment by our reference, or it cannot be used for money movement.

## Validating tests

- The same webhook delivered three times causes one state change and one ledger posting.
- Two different events saying the same thing post once.
- The same idempotency key with different parameters is refused by the mock.
- A retry after a lost request with the provider's proof of non-receipt reuses the same key and pays once.

## Decision (Liz, in her own words)

_To be written after review._
