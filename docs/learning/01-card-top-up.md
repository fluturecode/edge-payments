# Learning module 1: a USD 100 card top-up, end to end

**Read time:** about 20 minutes. **Prerequisite:** none. **All amounts are synthetic**, and the USD 3.20 fee is illustrative, not any provider's price list.
Companion to the [accounting policy](../flows/accounting-policy.md) and [ADR-004](../adr/004-ledger.md).

> **How to read the provider details.** Provider behavior named here (idempotency keys, webhooks, disputes, payouts) was checked against the providers' public documentation when this module was written. Party roles such as "issuer" and "card network" are general industry background. Verify specifics against current docs before relying on them. Not affiliated with or endorsed by any provider named.

## 1. The customer problem

A customer of a marketplace wants to add USD 100 to their wallet with a card. The platform has to answer three questions correctly, every time:

1. How much do we owe this customer, and how much of it can they spend **right now**?
2. Where is the cash **actually** sitting?
3. What happens if the same message arrives twice, arrives late, or the money is later taken back?

## 2. The parties and what each one does

| Party | Role in this flow |
|---|---|
| **Customer** | Pays with a card |
| **Platform (this project)** | Owns the wallet. Its ledger records what it owes the customer |
| **Payment processor** (for example Stripe) | Takes the card details, requests approval, captures the payment, holds the funds, charges a fee, pays out to the platform's bank, and notifies the platform by webhook |
| **Card network** (for example Visa) | Routes authorization and settlement messages between the processor's bank and the customer's bank |
| **Issuer** (the customer's bank) | Decides whether to approve. Can later take the money back through a dispute |
| **Platform's bank** | Receives the processor's payout |

A bank-account top-up replaces the card network and issuer with an ACH pull and uses a connectivity provider (for example Plaid) to link the account. That variant is in accounting policy section 4.4.

## 3. The money movement

```mermaid
sequenceDiagram
    autonumber
    participant C as Customer
    participant P as Platform (ledger)
    participant S as Processor (Stripe)
    participant N as Card network + issuer bank
    participant B as Platform bank

    C->>P: Add USD 100 by card
    P->>S: Create payment (idempotency key)
    S->>N: Authorize USD 100
    N-->>S: Approved (a promise, not cash)
    S->>S: Capture
    S-->>P: Webhook: payment succeeded
    Note over P: Entry 1: provider receivable +100, wallet pending +100
    S-->>P: Fee known (USD 3.20)
    Note over P: Entry 2: fee expense +3.20, provider receivable -3.20
    Note over P: Risk window passes (policy)
    Note over P: Entry 3: wallet pending -100, wallet available +100
    N->>S: Settlement (days later)
    S->>B: Payout USD 96.80 (net of fee)
    Note over P: Entry 4: bank cash +96.80, provider receivable -96.80
```

### Who holds the money, and what could still reverse it

| After step | Where the cash is | What the customer can do | What could reverse it |
|---|---|---|---|
| Authorization | Nowhere yet (a promise) | Nothing | The issuer declines or the hold expires |
| Capture and webhook | Processor | Nothing: it is **pending** | A dispute, a refund |
| Risk window passes | Processor | Spend it: it is **available** | A dispute can still arrive; this is platform risk |
| Payout | Platform's bank | Spend it | A late dispute is recovered from future payouts |

Authorization, capture, settlement, payout and availability are **different moments at different companies**. Most payments confusion comes from treating them as one.

## 4. The ledger entries

Amounts in cents. Debit and credit are only left and right: assets and expenses grow on a debit, liabilities grow on a credit.

| # | Event | Debit | Credit | Amount |
|---|---|---|---|---|
| 1 | Payment succeeded | `assets:provider_receivable:stripe` | `liabilities:wallet:pending` | 10000 |
| 2 | Fee known | `expenses:processing_fees:stripe` | `assets:provider_receivable:stripe` | 320 |
| 3 | Risk window passes | `liabilities:wallet:pending` | `liabilities:wallet:available` | 10000 |
| 4 | Payout to bank | `assets:cash_bank` | `assets:provider_receivable:stripe` | 9680 |

After entry 4: the customer is owed 10000 (available), the platform holds 9680 in cash, 320 is a recorded cost, and the provider receivable is back to zero. Every entry balances on its own.

The first two entries are executed by a test: `posts the USD 100 card top-up from the accounting policy and stays balanced` in [`invariants.test.ts`](../../packages/ledger/test/invariants.test.ts).

## 5. The API interactions (generic shape)

1. The platform creates a payment at the processor and sends an **idempotency key**, so a retried request cannot charge twice.
2. The processor sends a **webhook** when the payment succeeds. Webhooks can arrive twice or out of order.
3. The platform verifies the webhook signature over the **raw body** before trusting it.
4. The platform posts the ledger entry using an idempotency key derived from the provider's event, so a duplicate delivery posts nothing new.
5. The processor's fee and payout are separate events, reconciled later against the processor's statements.

## 6. What can go wrong

| Failure | What happens | Where it is handled |
|---|---|---|
| Duplicate webhook | Second post is a no-op returning the original entry | `post_entry` idempotency; test `is idempotent` |
| Same key, different amount | Rejected as an error, not silently accepted | test `rejects the same idempotency key reused with a different request` |
| Two spends at once | Row locks plus a non-negative CHECK: one wins, the other fails cleanly | test `20 concurrent reserves ... exactly 5` |
| Customer disputes after the money is available | Provider withdraws the amount plus a fee; the platform reverses the credit | accounting policy 4.3; reversal tests |
| Customer already spent it | A wallet can never go negative, so the shortfall is a platform loss | accounting policy section 6 (decision recorded) |
| An entry that does not balance | The database refuses it | test `rejects an unbalanced entry and writes nothing` |

## 7. Alternatives we rejected

| Alternative | Why not |
|---|---|
| Credit `available` immediately | Simple, but exposes the platform to disputes and returns before the risk window passes |
| One wallet row with three number columns | Hides the movement from the ledger explorer and cannot enforce per-asset balance |
| App-only checks instead of database rules | Any bug, retry or future contributor can bypass them (ADR-004) |

## 8. Security and trade-offs

- The database, not the application, enforces balance, append-only history and non-negative wallets. The cost is more SQL, and hot shared accounts queue behind row locks.
- A database superuser can bypass these rules. The application never connects as one.

## 9. Checkpoint (answer from memory, then open the key)

1. Which accounts change when the payment succeeds, and why is the customer's credit **pending** first?
2. Where is the money physically after entry 1?
3. A dispute arrives after the payout. What happens, and who bears the loss if the customer already spent the money?
4. Why does a retried webhook not double-credit the customer?
5. Why can you not check a USDC to EUR conversion by comparing the two numbers?

<details>
<summary>Answer key</summary>

1. `provider_receivable` (debit) and `wallet:pending` (credit). The platform owes the customer from the moment the payment succeeds, but a card payment can still be disputed, so the customer cannot spend it yet.
2. At the processor. The ledger records what the processor owes the platform, not the processor's cash.
3. The processor withdraws the amount plus a dispute fee, and the platform reverses the customer's credit. If the customer already spent it, the wallet cannot go negative, so under the recorded policy the platform absorbs the loss, and production would use recovery (listed as a production gap).
4. The ledger entry is keyed on the provider's event. The same key with the same content returns the original entry and writes nothing.
5. They are different assets with different decimals. 1,000.00 USDC is 1,000,000,000 atomic units and EUR 920.00 is 92,000 cents, so equal-looking numbers mean nothing. Each asset gets its own balanced entry, joined by the quote.

</details>
