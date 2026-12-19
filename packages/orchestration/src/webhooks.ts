import type { Pool } from '@edge-payments/ledger';
import { isRejection, type Headers, type ProviderAdapter, type WebhookRejection } from '@edge-payments/provider-contracts';
import type { Clock } from './clock.ts';
import { inTransaction } from './db.ts';
import { receive } from './inbox.ts';

export type Ingested = { readonly accepted: true; readonly duplicate: boolean; readonly eventId: string } | { readonly accepted: false; readonly reason: WebhookRejection['reason'] };

/**
 * The webhook endpoint's whole job: verify the signature over the exact bytes received, store the event, answer quickly. Nothing is applied here.
 * Only a verified event is ever stored, and a duplicate delivery is recognised and acknowledged without a second effect.
 * Which tenant an event belongs to is the gateway's job (it maps the provider account to a tenant); here the caller supplies it.
 */
export async function ingestWebhook(
  pool: Pool,
  input: { adapter: ProviderAdapter; tenantId: string; raw: Uint8Array; headers: Headers; clock: Clock; role?: string },
): Promise<Ingested> {
  const verified = input.adapter.verifyWebhook(input.raw, input.headers);
  if (isRejection(verified)) return { accepted: false, reason: verified.reason };
  const stored = await inTransaction(pool, { tenantId: input.tenantId, ...(input.role !== undefined ? { role: input.role } : {}) }, (tx) =>
    receive(tx, {
      tenantId: input.tenantId,
      provider: verified.provider,
      providerAccount: verified.account,
      eventId: verified.eventId,
      payload: verified.body,
      receivedAt: input.clock.now(),
    }),
  );
  return { accepted: true, duplicate: !stored, eventId: verified.eventId };
}
