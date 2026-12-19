import type { Clock, Deps, OrchestratorConfig } from '@edge-payments/orchestration';
import { DEFAULT_CONFIG } from '@edge-payments/orchestration';
import type { ProviderAdapter } from '@edge-payments/provider-contracts';
import { MockProvider } from '@edge-payments/providers-mock';

export interface MockSlice {
  readonly deps: Deps;
  readonly provider: MockProvider;
}

/**
 * The mock-mode wiring: one mock provider registered under its own name, and nothing else. Evidence is `mock` end to end.
 * A real deployment builds its adapter map from configuration; this is the offline version used by tests and the walkthrough.
 */
export function createMockSlice(options: { clock: Clock; config?: Partial<OrchestratorConfig>; extraAdapters?: readonly ProviderAdapter[] }): MockSlice {
  const provider = new MockProvider({ clock: options.clock });
  const adapters = new Map<string, ProviderAdapter>([[provider.capability().provider, provider]]);
  for (const extra of options.extraAdapters ?? []) adapters.set(extra.capability().provider, extra);
  return { provider, deps: { adapters, clock: options.clock, config: { ...DEFAULT_CONFIG, ...options.config } } };
}
