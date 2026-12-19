import { UnknownAssetError } from './errors.ts';

/**
 * An asset is either fiat (identified by code) or a token (identified by network, chain and symbol).
 * Two different assets are never interchangeable, even if their numbers are equal (see accounting policy).
 */
export type AssetId =
  | { readonly kind: 'fiat'; readonly code: string }
  | {
      readonly kind: 'token';
      readonly symbol: string;
      readonly network: string;
      readonly chainId: string;
      readonly decimals: number;
      readonly contract?: string;
    };

/** Stable canonical key for an asset. Used for equality, map keys and (later) fingerprints. */
export function assetKey(asset: AssetId): string {
  if (asset.kind === 'fiat') return `fiat:${asset.code}`;
  return `token:${asset.network}:${asset.chainId}:${asset.symbol}:${asset.contract ?? ''}`;
}

export interface AssetRegistry {
  /** Number of decimal places (smallest-unit exponent) for a registered asset. Throws if unknown or inconsistent. */
  decimalsOf(asset: AssetId): number;
  has(asset: AssetId): boolean;
}

/**
 * The asset registry is the only source of decimals. An unregistered asset, or a token whose declared
 * decimals disagree with the registry, is rejected (fail closed).
 */
export function createAssetRegistry(entries: readonly AssetId[]): AssetRegistry {
  const byKey = new Map<string, number>();
  for (const entry of entries) {
    const decimals = entry.kind === 'fiat' ? fiatDecimals(entry.code) : entry.decimals;
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
      throw new UnknownAssetError(`Invalid decimals for ${assetKey(entry)}`);
    }
    byKey.set(assetKey(entry), decimals);
  }

  return {
    has: (asset) => byKey.has(assetKey(asset)),
    decimalsOf(asset) {
      const registered = byKey.get(assetKey(asset));
      if (registered === undefined) throw new UnknownAssetError(`Unregistered asset ${assetKey(asset)}`);
      if (asset.kind === 'token' && asset.decimals !== registered) {
        throw new UnknownAssetError(
          `Declared decimals ${asset.decimals} disagree with registry (${registered}) for ${assetKey(asset)}`,
        );
      }
      return registered;
    },
  };
}

// Fiat currencies registered so far all use 2 minor-unit digits. Add others explicitly (e.g. JPY=0) with a source.
function fiatDecimals(code: string): number {
  if (code === 'USD' || code === 'EUR') return 2;
  throw new UnknownAssetError(`No decimals defined for fiat code ${code}`);
}

/** Synthetic assets for mock mode and tests only. Real tokens are added by the ticket that verifies them. */
export const MOCK_USDC: AssetId = { kind: 'token', symbol: 'mUSDC', network: 'mock', chainId: 'mock-1', decimals: 6 };
export const MOCK_WEI: AssetId = { kind: 'token', symbol: 'mWEI', network: 'mock', chainId: 'mock-1', decimals: 18 };
export const USD: AssetId = { kind: 'fiat', code: 'USD' };
export const EUR: AssetId = { kind: 'fiat', code: 'EUR' };

export const defaultAssetRegistry: AssetRegistry = createAssetRegistry([USD, EUR, MOCK_USDC, MOCK_WEI]);
