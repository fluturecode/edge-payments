/**
 * Provider contracts, DRAFT v0.1 (ADR-008). Not frozen: the plan freezes this after the Edge SDK source spike.
 *
 * Rules every adapter follows:
 *  - An adapter translates between one provider and these types. It never touches the ledger or the database.
 *  - `submit` NEVER throws on an ambiguous outcome (timeout, dropped connection, a 5xx after sending). It returns `unknown`,
 *    and the orchestrator then asks `lookup`. Throwing would invite a caller to retry blindly (invariant 5).
 *  - `evidence` says what actually ran. A mock adapter says `mock`; an adapter reading a sandbox says `sandbox`. It must be true.
 */
import type { Amount } from '@edge-payments/domain';

/** What a record or an adapter is backed by. The label must match what actually ran (invariant 7). */
export type Evidence = 'mock' | 'simulated' | 'sandbox' | 'testnet';
/** There is deliberately no 'live': production endpoints are rejected (invariant 7). */
export type Mode = 'mock' | 'sandbox' | 'testnet';

export const LEG_KINDS = [
  'card_collection',
  'bank_pull',
  'fx_conversion',
  'onramp',
  'chain_transfer',
  'offramp',
  'local_payout',
  'simulated_handoff',
] as const;
export type LegKind = (typeof LEG_KINDS)[number];

export type ProviderRole = 'PaymentRail' | 'BankConnectivity' | 'QuoteProvider' | 'RampProvider' | 'WalletProvider' | 'LedgerMirror' | 'EventSource';

export interface ProviderCapability {
  readonly provider: string;
  readonly evidence: Evidence;
  readonly roles: readonly ProviderRole[];
  /** Leg kinds this adapter can carry out. The orchestrator refuses to give it any other. */
  readonly legKinds: readonly LegKind[];
  readonly settlementModel: string;
}

export type AccessStatus = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** The statuses a provider can report for one of our legs. Our own states (PLANNED, SUBMITTING, UNKNOWN, EXCEPTION) are not the provider's to report. */
export type ReportedStatus = 'SUBMITTED' | 'PENDING' | 'SETTLED' | 'FAILED' | 'RETURNED' | 'CANCELED';

export interface SubmitRequest {
  /** Our reference for this leg. The provider stores it, and `lookup` finds the payment by it. */
  readonly reference: string;
  /**
   * Stable for the life of the leg: every retry of the same leg sends the same key, which is what makes a retry safe on a provider
   * that supports keys. The adapter maps it to the provider's own scheme and length limits (ADR-009).
   */
  readonly idempotencyKey: string;
  readonly kind: LegKind;
  readonly amount: Amount;
}

export type SubmitResult =
  | { readonly outcome: 'accepted'; readonly providerRef: string; readonly status: 'SUBMITTED' | 'PENDING' }
  /**
   * The provider said no, or confirmed it never received the request. `safeToRetry` is true ONLY when the provider's answer proves
   * it did nothing (for example: rejected before processing, or the connection was refused). When in doubt it is false, or the
   * result is `unknown` instead.
   */
  | { readonly outcome: 'rejected'; readonly reason: string; readonly safeToRetry: boolean }
  /** We cannot tell whether the provider acted. Never retry blindly: look it up. */
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface LookupRequest {
  readonly reference: string;
  readonly providerRef?: string;
}

export type LookupResult =
  | { readonly state: 'found'; readonly providerRef: string; readonly status: ReportedStatus }
  /** Not found is NOT proof that nothing happened (it may not be visible yet), so it is inconclusive, never "failed". */
  | { readonly state: 'not_found' }
  | { readonly state: 'unavailable'; readonly reason: string };

/** A provider event whose signature has been checked over the raw body. Only verified events may reach the inbox. */
export interface VerifiedEvent {
  readonly provider: string;
  readonly account: string;
  /** The provider's own id for the event; with provider and account it is the dedupe key. */
  readonly eventId: string;
  /** The parsed event body, as the provider sent it. */
  readonly body: unknown;
}

export interface WebhookRejection {
  readonly rejected: true;
  readonly reason: 'bad_signature' | 'stale_timestamp' | 'malformed' | 'missing_signature';
}

export interface CanonicalLegEvent {
  readonly eventId: string;
  /** Our reference, when the provider echoes it back. */
  readonly reference?: string;
  readonly providerRef: string;
  readonly status: ReportedStatus;
  readonly occurredAt: string;
  /** Provider fee in the leg's asset, as a base-10 integer string of smallest units. */
  readonly fee?: string;
  readonly reason?: string;
}

export type Headers = Readonly<Record<string, string | undefined>>;

export interface ProviderAdapter {
  capability(): ProviderCapability;
  healthCheck(): Promise<AccessStatus>;
  submit(request: SubmitRequest): Promise<SubmitResult>;
  lookup(request: LookupRequest): Promise<LookupResult>;
  verifyWebhook(raw: Uint8Array, headers: Headers): VerifiedEvent | WebhookRejection;
  mapEvent(event: VerifiedEvent): CanonicalLegEvent[];
}

export function isRejection(result: VerifiedEvent | WebhookRejection): result is WebhookRejection {
  return 'rejected' in result;
}

/**
 * The closed set of errors that cross the contract boundary. Messages never include secrets or personal data.
 * Adapters return outcomes for expected provider behavior; these are for the orchestrator's own refusals.
 */
export const CONTRACT_ERRORS = [
  'UnsupportedRail',
  'QuoteUnavailable',
  'InsufficientFunds',
  'PolicyDenied',
  'StaleApproval',
  'ProviderUnavailable',
  'UncertainOutcome',
  'EnvironmentRejected',
  'TenantViolation',
] as const;
export type ContractErrorCode = (typeof CONTRACT_ERRORS)[number];

export class ContractError extends Error {
  readonly code: ContractErrorCode;
  constructor(code: ContractErrorCode, message: string) {
    super(message);
    this.name = code;
    this.code = code;
  }
}
