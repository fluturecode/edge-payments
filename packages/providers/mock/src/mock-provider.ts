import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { assetKey } from '@edge-payments/domain';
import type {
  AccessStatus,
  CanonicalLegEvent,
  Headers,
  LegKind,
  LookupRequest,
  LookupResult,
  ProviderAdapter,
  ProviderCapability,
  ReportedStatus,
  SubmitRequest,
  SubmitResult,
  VerifiedEvent,
  WebhookRejection,
} from '@edge-payments/provider-contracts';
import type { Delivery } from './replay.ts';

/** What the mock does with the next `submit` for a reference. The default is `accept`. */
export type Fault =
  | 'accept'
  /** The provider says no. Final. */
  | 'reject'
  /** The connection was refused: the provider never saw the request and says so. Safe to retry. */
  | 'unavailable'
  /** The request was lost on the way. The provider never saw it, but the caller cannot tell: the result is `unknown`. */
  | 'timeout-before-accept'
  /** The provider accepted and acted, but the answer was lost on the way back. The result is `unknown`, and a retry must not pay twice. */
  | 'timeout-after-accept';

/** What the mock does with the next `lookup` for a reference. */
export type LookupFault = 'hide' | 'unavailable';

export interface MockOptions {
  readonly clock: { now(): Date };
  /** Signs webhooks. Generated per instance by default, so no secret ever lives in source. */
  readonly webhookSecret?: string;
  readonly account?: string;
  /** The provider name on legs and in events. Defaults to 'mock'. A second instance with another name lets a test prove nothing ever fails over to it. */
  readonly name?: string;
}

interface Payment {
  readonly providerRef: string;
  readonly reference: string;
  readonly fingerprint: string;
  status: ReportedStatus;
}

export const SIGNATURE_HEADER = 'x-mock-signature';
export const TOLERANCE_SECONDS = 300;
const STATUSES: readonly ReportedStatus[] = ['SUBMITTED', 'PENDING', 'SETTLED', 'FAILED', 'RETURNED', 'CANCELED'];

export class MockProvider implements ProviderAdapter {
  readonly #clock: { now(): Date };
  readonly #secret: string;
  readonly #account: string;
  readonly #name: string;
  readonly #byKey = new Map<string, Payment>();
  readonly #submitFaults = new Map<string, Fault[]>();
  readonly #lookupFaults = new Map<string, LookupFault[]>();
  #providerRefs = 0;
  #events = 0;

  /** Every call the mock received, so a test can prove how many times the provider was actually asked. */
  readonly calls: { submits: SubmitRequest[]; lookups: LookupRequest[] } = { submits: [], lookups: [] };
  /** Webhooks the mock has sent, in the order it sent them. */
  readonly sent: Delivery[] = [];

  constructor(options: MockOptions) {
    this.#clock = options.clock;
    this.#secret = options.webhookSecret ?? randomBytes(32).toString('hex');
    this.#account = options.account ?? 'mock_acct_1';
    this.#name = options.name ?? 'mock';
  }

  // --------------------------------------------------------------- scripting the mock

  /** Queue faults for the next `submit` calls for this reference (one per call). Calls after the queue empties are accepted. */
  scriptSubmit(reference: string, faults: readonly Fault[]): void {
    this.#submitFaults.set(reference, [...faults]);
  }

  /** Queue faults for the next `lookup` calls for this reference. After the queue empties, lookups tell the truth. */
  scriptLookup(reference: string, faults: readonly LookupFault[]): void {
    this.#lookupFaults.set(reference, [...faults]);
  }

  /** How many distinct payments the provider actually holds. A retry that pays twice would make this 2. */
  paymentsHeld(): number {
    return this.#byKey.size;
  }

  statusOf(reference: string): ReportedStatus | undefined {
    for (const p of this.#byKey.values()) if (p.reference === reference) return p.status;
    return undefined;
  }

  /**
   * The provider's side of the story moves on: the payment reaches `status`, and the mock sends a signed webhook about it.
   * Returns the delivery so a test can send it, duplicate it, reorder it or tamper with it.
   */
  emit(reference: string, status: ReportedStatus, extra: { fee?: bigint; reason?: string } = {}): Delivery {
    const payment = [...this.#byKey.values()].find((p) => p.reference === reference);
    if (!payment) throw new Error(`the mock holds no payment with reference ${reference}`);
    payment.status = status;
    this.#events += 1;
    const created = Math.floor(this.#clock.now().getTime() / 1000);
    const body = {
      id: `evt_${this.#name}_${this.#events}`,
      type: `payment.${status.toLowerCase()}`,
      created,
      data: {
        reference,
        provider_ref: payment.providerRef,
        status,
        ...(extra.fee !== undefined ? { fee: extra.fee.toString(10) } : {}),
        ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      },
    };
    const raw = new TextEncoder().encode(JSON.stringify(body));
    const delivery: Delivery = { eventId: body.id, raw, headers: { [SIGNATURE_HEADER]: this.signAt(raw, new Date(created * 1000)) } };
    this.sent.push(delivery);
    return delivery;
  }

  /** Sign a raw body as the provider would at `at`. Used by `emit`, and by tests that need a validly signed but stale delivery. */
  signAt(raw: Uint8Array, at: Date): string {
    const t = Math.floor(at.getTime() / 1000);
    const v1 = createHmac('sha256', this.#secret).update(`${t}.`).update(raw).digest('hex');
    return `t=${t},v1=${v1}`;
  }

  // ----------------------------------------------------------------- the adapter contract

  capability(): ProviderCapability {
    return {
      provider: this.#name,
      evidence: 'mock',
      roles: ['PaymentRail', 'EventSource'],
      legKinds: ['local_payout', 'card_collection'],
      settlementModel: 'simulated: settles when a test or the walkthrough says so',
    };
  }

  async healthCheck(): Promise<AccessStatus> {
    return { ok: true };
  }

  async submit(request: SubmitRequest): Promise<SubmitResult> {
    this.calls.submits.push(request);
    const fault = this.#submitFaults.get(request.reference)?.shift() ?? 'accept';
    if (fault === 'reject') return { outcome: 'rejected', reason: 'the mock was told to reject this request', safeToRetry: false };
    if (fault === 'unavailable') return { outcome: 'rejected', reason: 'the mock provider is unavailable (connection refused)', safeToRetry: true };
    if (fault === 'timeout-before-accept') return { outcome: 'unknown', reason: 'timed out; the request never reached the provider' };

    const fingerprint = `${assetKey(request.amount.asset)}:${request.amount.units.toString(10)}:${request.kind satisfies LegKind}:${request.reference}`;
    let payment = this.#byKey.get(request.idempotencyKey);
    if (payment && payment.fingerprint !== fingerprint) {
      // The same key with a different request is an error, as at real providers (ADR-009). Nothing is created.
      return { outcome: 'rejected', reason: 'idempotency key reused with different parameters', safeToRetry: false };
    }
    if (!payment) {
      this.#providerRefs += 1;
      payment = { providerRef: `${this.#name}pay_${this.#providerRefs}`, reference: request.reference, fingerprint, status: 'SUBMITTED' };
      this.#byKey.set(request.idempotencyKey, payment);
    }
    // A repeat of an accepted request returns the original result and creates nothing new.
    if (fault === 'timeout-after-accept') return { outcome: 'unknown', reason: 'timed out waiting for the answer; the provider had already accepted' };
    return { outcome: 'accepted', providerRef: payment.providerRef, status: 'SUBMITTED' };
  }

  async lookup(request: LookupRequest): Promise<LookupResult> {
    this.calls.lookups.push(request);
    const fault = this.#lookupFaults.get(request.reference)?.shift();
    if (fault === 'unavailable') return { state: 'unavailable', reason: 'the mock lookup endpoint is unavailable' };
    if (fault === 'hide') return { state: 'not_found' }; // exists, but is not visible yet
    for (const p of this.#byKey.values()) {
      if (p.reference === request.reference) return { state: 'found', providerRef: p.providerRef, status: p.status };
    }
    return { state: 'not_found' };
  }

  verifyWebhook(raw: Uint8Array, headers: Headers): VerifiedEvent | WebhookRejection {
    const header = headers[SIGNATURE_HEADER];
    if (!header) return { rejected: true, reason: 'missing_signature' };
    const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
    if (!match) return { rejected: true, reason: 'malformed' };
    const t = Number(match[1]);
    // The signature is checked over the exact bytes received, BEFORE anything is parsed or trusted, including the timestamp.
    const expected = createHmac('sha256', this.#secret).update(`${t}.`).update(raw).digest();
    const given = Buffer.from(match[2]!, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { rejected: true, reason: 'bad_signature' };
    if (Math.abs(this.#clock.now().getTime() / 1000 - t) > TOLERANCE_SECONDS) return { rejected: true, reason: 'stale_timestamp' };
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return { rejected: true, reason: 'malformed' };
    }
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || id.length === 0) return { rejected: true, reason: 'malformed' };
    return { provider: this.#name, account: this.#account, eventId: id, body };
  }

  mapEvent(event: VerifiedEvent): CanonicalLegEvent[] {
    const body = event.body as { id?: string; created?: number; data?: { reference?: unknown; provider_ref?: unknown; status?: unknown; fee?: unknown; reason?: unknown } };
    const data = body.data;
    if (!data || typeof data.provider_ref !== 'string' || typeof data.status !== 'string' || !STATUSES.includes(data.status as ReportedStatus)) return [];
    return [
      {
        eventId: event.eventId,
        ...(typeof data.reference === 'string' ? { reference: data.reference } : {}),
        providerRef: data.provider_ref,
        status: data.status as ReportedStatus,
        occurredAt: new Date((body.created ?? 0) * 1000).toISOString(),
        ...(typeof data.fee === 'string' && /^(0|[1-9][0-9]*)$/.test(data.fee) ? { fee: data.fee } : {}),
        ...(typeof data.reason === 'string' ? { reason: data.reason.slice(0, 200) } : {}),
      },
    ];
  }
}
