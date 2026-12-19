# Accounting policy (draft for review)

**Status:** Proposed. Gates the ledger work (EP-02). Companion to [ADR-004](../adr/004-ledger.md).
**All amounts are synthetic and illustrative.** Fee amounts are placeholders, not any provider's fee schedule. Real fee data comes from sandbox evidence and is labeled as such.

This document answers one question: *when money moves, which accounts change, and why?* It is also the best place to learn the flows. Read it before the code.

## 1. Rules of the book

1. **Double entry.** Every journal entry has at least two lines. For each asset, total debits equal total credits. The database rejects an entry that doesn't balance (ADR-004).
2. **Per asset, never across assets.** USD and USDC are different assets. We never "balance" them by comparing numbers. A conversion is two balanced entries, one per asset, linked by a clearing account and a quote record.
3. **Append-only.** Posted entries are never edited or deleted. A mistake or a return is a new, compensating entry that points back to the original.
4. **Integer units.** Amounts are integers in the asset's smallest unit (cents for USD, atomic units for tokens). No floats.
5. **Provider is authoritative for its own state.** The ledger records what we *owe* and *are owed*. It does not pretend a provider's sandbox balance is real money.
6. **Evidence label on every entry.** Each entry carries `evidence`: `mock`, `simulated`, `sandbox` or `testnet`, matching what actually happened.

## 2. Sign convention

Assets and expenses are debit-normal. Liabilities, revenue and equity are credit-normal. Lines store positive amounts with a side (`debit` or `credit`); balances are computed by account type.

## 3. Chart of accounts (per tenant, per asset)

| Account | Type | Meaning |
|---|---|---|
| `assets:provider_receivable:<provider>` | Asset | Money a provider holds for us that has been captured but not yet paid out to our bank |
| `assets:cash_bank` | Asset | Cash settled at our bank (simulated in sandbox) |
| `assets:treasury:<network>` | Asset | Stablecoin or crypto we control (wallet, vault) |
| `liabilities:wallet:available` | Liability | What we owe a customer that they can spend or withdraw now |
| `liabilities:wallet:pending` | Liability | Credited but not yet spendable (risk or settlement window) |
| `liabilities:wallet:reserved` | Liability | Held for an in-flight payment or approval |
| `liabilities:payout_in_flight` | Liability | Left the wallet, not yet confirmed settled by the provider |
| `expenses:processing_fees:<provider>` | Expense | Fees charged by a provider |
| `expenses:dispute_fees:<provider>` | Expense | Dispute fees charged by a provider |
| `expenses:chargeback_losses` | Expense | Disputed funds we could not recover from the customer |
| `revenue:platform_fees` | Revenue | Fees we charge customers |
| `clearing:fx` | Clearing | One per asset. Holds the in-between leg of a conversion |
| `suspense:unmatched` | Clearing | Parking account for reconciliation exceptions |

Wallet accounts are flagged **non-negative**: the database refuses a posting that would take them below zero (concurrency-safe, see ADR-004).

## 4. Worked flows

Amounts in USD cents. Illustrative fee: 320 (USD 3.20) on a USD 100.00 charge.

### 4.1 Card top-up of USD 100.00, platform bears the fee

| Step | Event (evidence: `sandbox` in the Stripe demo) | Debit | Credit | Amount |
|---|---|---|---|---|
| 1 | Payment succeeds (funds captured at the provider) | `provider_receivable:stripe` | `wallet:pending` | 10000 |
| 1b | Fee known from the balance transaction | `expenses:processing_fees:stripe` | `provider_receivable:stripe` | 320 |
| 2 | Release policy met (e.g. after the risk window) | `wallet:pending` | `wallet:available` | 10000 |
| 3 | Provider pays out to our bank (net) | `cash_bank` | `provider_receivable:stripe` | 9680 |

After step 3: the customer owns 10000 (available), we hold 9680 in the bank, and the 320 fee is an expense. The ledger balances at every step.

**Why pending first?** Authorization, capture, settlement and dispute exposure happen at different times. Crediting `pending` records that we owe the customer but should not let them spend yet. When funds become `available` is a policy decision (see section 6).

### 4.2 Refund of the full USD 100.00

| Debit | Credit | Amount |
|---|---|---|
| `wallet:available` (or `wallet:pending` if not yet released) | `provider_receivable:stripe` | 10000 |

The processing fee is **not** assumed to be returned. Whether a provider returns fees on refund is verified from its docs and recorded on the provider page. If it is not returned, the fee stays an expense.

### 4.3 Dispute (chargeback) with illustrative dispute fee 1500

| Event | Debit | Credit | Amount |
|---|---|---|---|
| Dispute opened: provider withdraws the amount plus a fee | `wallet:available` (reverses the credit) | `provider_receivable:stripe` | 10000 |
| | `expenses:dispute_fees:stripe` | `provider_receivable:stripe` | 1500 |
| Dispute won: provider returns funds | `provider_receivable:stripe` | `wallet:available` | 10000 |
| Dispute lost, customer already spent the funds | `expenses:chargeback_losses` | (the wallet debit cannot go negative, so the shortfall is parked) `suspense:unmatched` | policy, see section 6 |

The last row is deliberately incomplete: it is a decision for Liz (section 6).

### 4.4 Bank pull (ACH) with a later return

| Step | Debit | Credit | Amount |
|---|---|---|---|
| Pull initiated and accepted | `provider_receivable:plaid_transfer` | `wallet:pending` | 5000 |
| Funds settle | `cash_bank` | `provider_receivable:plaid_transfer` | 5000 |
| Release after the return window | `wallet:pending` | `wallet:available` | 5000 |
| **Return** (e.g. a simulated return before release) | `wallet:pending` | `provider_receivable:plaid_transfer` | 5000 |

A return after release would hit `wallet:available` and face the same shortfall question as a lost dispute.

### 4.5 Reservation for a payout

| Step | Debit | Credit | Amount |
|---|---|---|---|
| Hold (approval granted) | `wallet:available` | `wallet:reserved` | 2500 |
| Payout submitted | `wallet:reserved` | `payout_in_flight` | 2500 |
| Provider confirms | `payout_in_flight` | `cash_bank` or `treasury:<network>` | 2500 |
| Release (approval expired or rejected) | `wallet:reserved` | `wallet:available` | 2500 |

The hold is a real journal entry. The reservation record only tracks its status and expiry (ADR-004).

### 4.5b Conversion USDC to EUR (two entries, one quote)

Entry 1 in **USDC**: Debit `clearing:fx` (USDC) / Credit `treasury` (USDC), amount in atomic units.
Entry 2 in **EUR**: Debit `treasury`/`cash_bank` (EUR) / Credit `clearing:fx` (EUR), amount in cents.
Fees are separate entries. The two clearing balances do not net numerically; the quote record (rate, expiry, provider reference) is what ties them together and what reconciliation checks.

## 5. Pending vs available vs reserved

| State | Meaning | Spendable? |
|---|---|---|
| Pending | Credited, but a risk or settlement window is open | No |
| Available | Free to spend or withdraw | Yes |
| Reserved | Held for an in-flight or awaiting-approval payment | No |

The sum of the three is what we owe the customer. The UI shows them separately and never adds balances across different assets.

## 6. Decisions

Accepted by Liz on 2026-12-19:

1. **Fees: the platform bears the processing fee by default; the fee bearer is configurable.** Default (`fee_bearer = platform`): the customer is credited the full amount and the fee is an expense (section 4.1). With `fee_bearer = customer`: the wallet is credited the net amount (9680) and no expense is booked. Both variants are tested. The UI and ledger explorer show the fee as its own line.
2. **Release timing: a per-rail policy.** `pending` becomes `available` after the rail's settlement event plus that rail's hold window. Cards and bank transfers have separate windows because their risk differs (late disputes versus return windows). Defaults are realistic and configurable. In mock mode the injectable clock shortens the windows so a viewer can watch the transition live; the UI labels this "accelerated clock (demo)". Exact windows are set from verified provider docs and recorded on each provider page.
3. **Lost disputes and returns on already-spent funds: the platform absorbs the loss, and wallets never go negative.** The loss is booked to `expenses:chargeback_losses`. The UI shows an **at-risk amount** (pending funds exposed to disputes or returns). Negative balances with recovery are the more common production approach and are listed as a production gap in `docs/security/production-gaps.md`.

Defaults still open (change any time):

4. **Provider fees on refunds.** Assumed *not returned* until the provider's docs show otherwise (verify per provider).
5. **Rounding.** Provider amounts are authoritative. Fees we compute round half-even to the smallest unit; a difference over 1 unit becomes a reconciliation exception.

## 7. Learning checkpoint (30-45 minutes)

Without looking, draw the money movement for 4.1 and answer:
1. Which account holds the customer's claim at each step, and why is the first credit `pending`?
2. Where is the money physically at step 1, and who is authoritative for it?
3. A dispute arrives after step 3. Walk the entries, and say what happens if the customer already spent the funds.
4. Why can a USDC conversion not be checked by comparing the USDC and EUR amounts?
