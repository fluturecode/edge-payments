import type { ProviderAdapter, SubmitResult } from '@edge-payments/provider-contracts';
import type { BackoffOptions } from './backoff.ts';
import type { Clock } from './clock.ts';
import type { LegKind } from './legs.ts';

export interface OrchestratorConfig {
  /** After this many lookups that could not say what happened, the leg becomes EXCEPTION for a human. Nothing is ever resubmitted. */
  readonly maxInconclusiveLookups: number;
  /** Wait between lookups of an UNKNOWN leg. */
  readonly lookupDelayMs: number;
  /** How long to wait before looking at an event again when its leg has not recorded the submit result yet. */
  readonly parkDelayMs: number;
  /**
   * How long after a top-up settles its funds stay `pending` before they become `available` (accounting policy, decision 2: a per-rail policy).
   * Defaults are illustrative, not any provider's real window. In mock mode a short window and the injected clock make the release watchable
   * ("accelerated clock (demo)").
   */
  readonly holdWindowMs: Readonly<Partial<Record<LegKind, number>>>;
  readonly submitBackoff?: BackoffOptions;
}

export const DEFAULT_CONFIG: OrchestratorConfig = {
  maxInconclusiveLookups: 3,
  lookupDelayMs: 5_000,
  parkDelayMs: 2_000,
  holdWindowMs: { card_collection: 2 * 24 * 60 * 60 * 1000, bank_pull: 5 * 24 * 60 * 60 * 1000 },
};

export interface Deps {
  /** The only way to reach a provider. A leg is always sent to the provider named on it; no code path picks another one (ADR-003: no failover). */
  readonly adapters: ReadonlyMap<string, ProviderAdapter>;
  readonly clock: Clock;
  readonly config: OrchestratorConfig;
  /**
   * Test seam. Runs right after a provider has answered a submit and BEFORE the answer is recorded. Throw `SimulatedCrash` here to model the
   * process dying at the worst moment: the provider has acted, and we have not written anything down.
   */
  readonly afterSubmit?: (info: { legId: string; result: SubmitResult }) => void | Promise<void>;
}
