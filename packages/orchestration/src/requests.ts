import { makeAmount, type Amount } from '@edge-payments/domain';
import { reserveFunds, type Pool } from '@edge-payments/ledger';
import { loadWalletAccounts } from './chart.ts';
import type { Deps } from './config.ts';
import { requireAdapter } from './handlers.ts';
import { inTransaction } from './db.ts';
import { createIntent, type Intent } from './intents.ts';
import { createLeg, type Leg } from './legs.ts';
import { enqueue } from './outbox.ts';

export interface PayoutRequest {
  readonly tenantId: string;
  /** Idempotency key chosen by the caller. A retry of the same request returns the original; the same key with a different amount is an error. */
  readonly requestKey: string;
  readonly wallet: string;
  readonly provider: string;
  readonly amount: Amount;
  /** Database role for the transaction. Production runs as `app_rw` by login; tests and the walkthrough pass it explicitly. */
  readonly role?: string;
}

export interface Started {
  readonly intent: Intent;
  readonly leg: Leg;
  readonly replayed: boolean;
}

/**
 * Ask for a payout. In ONE transaction: hold the funds, create the intent and its leg, and write the outbox row that says "call the provider".
 * They commit together or not at all, so there is never a hold with no pending call, nor a call with no hold. The provider is not contacted here:
 * a worker does that later, from the outbox.
 */
export async function startPayout(pool: Pool, deps: Deps, request: PayoutRequest): Promise<Started> {
  const kind = 'local_payout';
  const evidence = requireAdapter(deps, request.provider, kind).capability().evidence; // the label comes from what will actually run, never from the caller
  return inTransaction(pool, { tenantId: request.tenantId, ...(request.role !== undefined ? { role: request.role } : {}) }, async (tx) => {
    const accounts = await loadWalletAccounts(tx, request.tenantId, request.wallet, request.provider, request.amount.asset);
    const hold = await reserveFunds(tx, {
      tenantId: request.tenantId,
      idempotencyKey: `payout:${request.requestKey}:hold`,
      available: accounts.available,
      reserved: accounts.reserved,
      amount: makeAmount(request.amount.asset, request.amount.units),
      evidence,
    });
    const { intent, replayed } = await createIntent(tx, {
      tenantId: request.tenantId,
      requestKey: `payout:${request.requestKey}`,
      kind: 'payout',
      wallet: request.wallet,
      provider: request.provider,
      evidence,
      amount: request.amount,
      reservationId: hold.reservationId,
    });
    const { leg } = await createLeg(tx, {
      tenantId: request.tenantId,
      requestKey: `payout:${request.requestKey}:leg`,
      intentId: intent.id,
      kind,
      provider: request.provider,
      evidence,
      amount: request.amount,
    });
    // A replay must not queue a second submit for a leg that may already be well on its way.
    if (!replayed) await enqueue(tx, { tenantId: request.tenantId, legId: leg.id, kind: 'leg.submit', availableAt: deps.clock.now() });
    return { intent, leg, replayed };
  });
}

export type TopUpRequest = PayoutRequest;

/** Ask for a card top-up. No funds are held (money is coming in, not going out); the wallet is credited only when the provider says the payment succeeded. */
export async function startTopUp(pool: Pool, deps: Deps, request: TopUpRequest): Promise<Started> {
  const kind = 'card_collection';
  const evidenceOfAdapter = requireAdapter(deps, request.provider, kind).capability().evidence;
  return inTransaction(pool, { tenantId: request.tenantId, ...(request.role !== undefined ? { role: request.role } : {}) }, async (tx) => {
    await loadWalletAccounts(tx, request.tenantId, request.wallet, request.provider, request.amount.asset); // refuse early if the wallet is not onboarded
    const { intent, replayed } = await createIntent(tx, {
      tenantId: request.tenantId,
      requestKey: `topup:${request.requestKey}`,
      kind: 'card_top_up',
      wallet: request.wallet,
      provider: request.provider,
      evidence: evidenceOfAdapter,
      amount: request.amount,
    });
    const { leg } = await createLeg(tx, {
      tenantId: request.tenantId,
      requestKey: `topup:${request.requestKey}:leg`,
      intentId: intent.id,
      kind,
      provider: request.provider,
      evidence: evidenceOfAdapter,
      amount: request.amount,
    });
    // A replay must not queue a second submit for a leg that may already be well on its way.
    if (!replayed) await enqueue(tx, { tenantId: request.tenantId, legId: leg.id, kind: 'leg.submit', availableAt: deps.clock.now() });
    return { intent, leg, replayed };
  });
}
