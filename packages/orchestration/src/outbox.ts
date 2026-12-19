import type { Tx } from '@edge-payments/ledger';
import { claim, type ClaimOptions } from './leases.ts';

export type OutboxKind = 'leg.submit' | 'leg.lookup' | 'leg.release';

export interface OutboxItem {
  readonly table: 'outbox';
  readonly id: string;
  readonly tenantId: string;
  readonly legId: string;
  readonly kind: OutboxKind;
  /** How many times this row has been claimed, including this claim. */
  readonly attempts: number;
  readonly leaseToken: string;
}

export interface Enqueue {
  readonly tenantId: string;
  readonly legId: string;
  readonly kind: OutboxKind;
  /** Not before this time. Callers pass `clock.now()` (or later, for a delay): all time comes from the injected clock, never from the database's own. */
  readonly availableAt: Date;
}

/**
 * Record our decision to call a provider. Call this in the SAME transaction that creates the leg and holds the funds: they commit
 * together or not at all, so there is never a hold without a pending call, nor a call without a hold.
 * Enqueueing the same work for the same leg twice is a no-op while the first is still open. Returns whether a row was created.
 */
export async function enqueue(tx: Tx, input: Enqueue): Promise<boolean> {
  const { rowCount } = await tx.query(
    `insert into outbox (tenant_id, leg_id, kind, available_at)
     values ($1, $2, $3, $4::timestamptz)
     on conflict (tenant_id, leg_id, kind) where status in ('READY', 'LEASED') do nothing`,
    [input.tenantId, input.legId, input.kind, input.availableAt],
  );
  return rowCount === 1;
}

export async function claimOutbox(tx: Tx, options: ClaimOptions): Promise<OutboxItem[]> {
  const claimed = await claim(tx, 'outbox', options);
  return claimed.map((c) => ({
    table: 'outbox',
    id: c.id,
    tenantId: c.tenantId,
    legId: c.row['leg_id'] as string,
    kind: c.row['kind'] as OutboxKind,
    attempts: c.attempts,
    leaseToken: c.leaseToken,
  }));
}
