import type { Tx } from '@edge-payments/ledger';
import { claim, type ClaimOptions } from './leases.ts';

export interface InboxItem {
  readonly table: 'inbox';
  readonly id: string;
  readonly tenantId: string;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventId: string;
  /** The verified provider event, exactly as stored. */
  readonly payload: unknown;
  readonly attempts: number;
  readonly leaseToken: string;
}

export interface ReceiveEvent {
  readonly tenantId: string;
  readonly provider: string;
  readonly providerAccount?: string;
  /** The provider's own id for the event. With the provider and account it is the dedupe key. */
  readonly eventId: string;
  /** The verified event. Signature verification happens BEFORE this call, over the raw body. */
  readonly payload: unknown;
  /** When it arrived, from the injected clock. It is also the earliest time a worker may process it. */
  readonly receivedAt: Date;
}

/**
 * Store a verified provider event. A second delivery of the same (provider, account, event id) is ignored, so one event can only ever
 * cause one state change. Returns whether this call stored it (false means it was a duplicate).
 */
export async function receive(tx: Tx, event: ReceiveEvent): Promise<boolean> {
  const { rowCount } = await tx.query(
    `insert into inbox (tenant_id, provider, provider_account, event_id, payload, received_at, available_at)
     values ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $6::timestamptz)
     on conflict (tenant_id, provider, provider_account, event_id) do nothing`,
    [event.tenantId, event.provider, event.providerAccount ?? 'default', event.eventId, JSON.stringify(event.payload), event.receivedAt],
  );
  return rowCount === 1;
}

export async function claimInbox(tx: Tx, options: ClaimOptions): Promise<InboxItem[]> {
  const claimed = await claim(tx, 'inbox', options);
  return claimed.map((c) => ({
    table: 'inbox',
    id: c.id,
    tenantId: c.tenantId,
    provider: c.row['provider'] as string,
    providerAccount: c.row['provider_account'] as string,
    eventId: c.row['event_id'] as string,
    payload: c.row['payload'],
    attempts: c.attempts,
    leaseToken: c.leaseToken,
  }));
}
