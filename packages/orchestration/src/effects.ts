import { makeAmount, parseUnits, type Amount } from '@edge-payments/domain';
import { postEntry, settleReservation, type Tx } from '@edge-payments/ledger';
import { loadWalletAccounts } from './chart.ts';
import type { Deps } from './config.ts';
import { getIntent, syncIntent, type Intent } from './intents.ts';
import { canTransition, transitionLeg, type Leg, type LegStatus } from './legs.ts';
import { enqueue } from './outbox.ts';

/** Any leg status. Whether the move is legal is decided by the state machine, in the database and in `canTransition`. */
export type Target = LegStatus;

export interface Context {
  readonly reason: string;
  readonly providerRef?: string;
  /** Provider fee in smallest units, when the event carried one. */
  readonly fee?: bigint;
}

async function reservationStatus(tx: Tx, tenantId: string, reservationId: string): Promise<'held' | 'released' | 'consumed'> {
  const { rows } = await tx.query<{ status: 'held' | 'released' | 'consumed' }>('select status from reservations where tenant_id = $1 and id = $2', [tenantId, reservationId]);
  if (!rows[0]) throw new Error('reservation not found for this tenant');
  return rows[0].status;
}

function entry(tx: Tx, leg: Leg, key: string, reference: string, lines: Parameters<typeof postEntry>[1]['lines']) {
  return postEntry(tx, { tenantId: leg.tenantId, idempotencyKey: key, reference, evidence: leg.evidence, lines });
}

/** The fee on a settled top-up is its own entry (accounting policy 4.1, step 1b). Idempotent on the leg: a second event cannot post it twice. */
export async function postTopUpFee(tx: Tx, leg: Leg, intent: Intent, fee: bigint): Promise<void> {
  if (fee <= 0n) return;
  const a = await loadWalletAccounts(tx, leg.tenantId, intent.wallet, intent.provider, leg.amount.asset);
  const amount: Amount = makeAmount(leg.amount.asset, fee);
  await entry(tx, leg, `topup:${leg.id}:fee`, 'processing fee', [
    { account: a.fees, side: 'debit', amount },
    { account: a.receivable, side: 'credit', amount },
  ]);
}

/** What moving a leg to `to` does to the books. Every posting is idempotent on the leg, so running this twice changes nothing. */
async function ledgerEffects(tx: Tx, deps: Deps, leg: Leg, intent: Intent, to: Target, ctx: Context): Promise<void> {
  const a = await loadWalletAccounts(tx, leg.tenantId, intent.wallet, intent.provider, leg.amount.asset);

  if (intent.kind === 'payout') {
    const reservationId = intent.reservationId;
    if (reservationId === null) throw new Error('a payout intent without a reservation');
    const consume = async () => {
      const status = await reservationStatus(tx, leg.tenantId, reservationId);
      if (status === 'held') {
        await settleReservation(tx, { tenantId: leg.tenantId, reservationId, idempotencyKey: `payout:${leg.id}:consume`, outcome: 'consumed', destination: a.inFlight });
      } else if (status === 'released') {
        throw new Error('the reservation was already released; refusing to send the payout');
      }
    };
    if (to === 'SUBMITTED' || to === 'PENDING') {
      await consume(); // the money has left the wallet and is now in flight
    } else if (to === 'SETTLED') {
      await consume();
      await entry(tx, leg, `payout:${leg.id}:settle`, 'payout settled', [
        { account: a.inFlight, side: 'debit', amount: leg.amount },
        { account: a.cash, side: 'credit', amount: leg.amount },
      ]);
    } else if (to === 'FAILED' || to === 'CANCELED') {
      const status = await reservationStatus(tx, leg.tenantId, reservationId);
      if (status === 'held') {
        await settleReservation(tx, { tenantId: leg.tenantId, reservationId, idempotencyKey: `payout:${leg.id}:release`, outcome: 'released' });
      } else if (status === 'consumed') {
        await entry(tx, leg, `payout:${leg.id}:return`, 'payout failed, funds returned', [
          { account: a.inFlight, side: 'debit', amount: leg.amount },
          { account: a.available, side: 'credit', amount: leg.amount },
        ]);
      }
    }
    // EXCEPTION and UNKNOWN deliberately change nothing: the funds stay exactly where they are until a human decides.
    return;
  }

  // card_top_up: nothing is owed to the customer until the provider says the payment succeeded.
  if (to === 'SETTLED') {
    await entry(tx, leg, `topup:${leg.id}:capture`, 'payment succeeded', [
      { account: a.receivable, side: 'debit', amount: leg.amount },
      { account: a.pending, side: 'credit', amount: leg.amount },
    ]);
    if (ctx.fee !== undefined) await postTopUpFee(tx, leg, intent, ctx.fee);
    const holdMs = deps.config.holdWindowMs[leg.kind] ?? 0;
    await enqueue(tx, { tenantId: leg.tenantId, legId: leg.id, kind: 'leg.release', availableAt: new Date(deps.clock.now().getTime() + holdMs) });
  }
}

/**
 * Move a leg to `to` and do everything that follows from it, in the caller's transaction: the state change, the ledger postings, and the
 * intent's status. They commit together or not at all. Returns false if the leg was no longer where the caller thought (someone else moved it).
 * An edge the state machine does not allow throws.
 */
export async function applyStatus(tx: Tx, deps: Deps, leg: Leg, to: Target, ctx: Context): Promise<boolean> {
  if (!canTransition(leg.status, to)) throw new Error(`illegal leg transition ${leg.status} -> ${to}`);
  const moved = await transitionLeg(tx, { tenantId: leg.tenantId, legId: leg.id, from: leg.status, to, reason: ctx.reason, ...(ctx.providerRef !== undefined ? { providerRef: ctx.providerRef } : {}) });
  if (!moved) return false;
  if (leg.intentId === null) throw new Error('an orchestrated leg always belongs to an intent');
  const intent = await getIntent(tx, leg.tenantId, leg.intentId);
  if (!intent) throw new Error('intent not found for this leg');
  await ledgerEffects(tx, deps, leg, intent, to, ctx);
  await syncIntent(tx, leg.tenantId, intent.id, ctx.reason);
  return true;
}

/** Parse a provider-reported fee. Amounts are exact integer strings; anything else is refused, never rounded. */
export function parseFee(fee: string | undefined): bigint | undefined {
  return fee === undefined ? undefined : parseUnits(fee);
}

