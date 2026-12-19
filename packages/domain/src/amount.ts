import { assetKey, type AssetId, type AssetRegistry } from './asset.ts';
import { AssetMismatchError, InvalidAmountError } from './errors.ts';

/** Largest value that fits the database column numeric(78,0) and a uint256 (ADR-004). */
export const MAX_UNITS = 2n ** 256n - 1n;

/** In code, units are a BigInt. On the wire and in the database they are a base-10 integer string. Never a float. */
export interface Amount {
  readonly asset: AssetId;
  readonly units: bigint;
}

export interface WireAmount {
  readonly asset: AssetId;
  readonly units: string;
}

const INTEGER_STRING = /^(0|[1-9][0-9]*)$/;
const DECIMAL_STRING = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** Parse a base-10 integer string of smallest units. Rejects everything else (floats, exponents, signs, spaces, leading zeros). */
export function parseUnits(value: unknown): bigint {
  if (typeof value !== 'string') throw new InvalidAmountError('Units must be a string');
  if (!INTEGER_STRING.test(value)) throw new InvalidAmountError('Units must be a non-negative base-10 integer string');
  const units = BigInt(value);
  if (units > MAX_UNITS) throw new InvalidAmountError('Units exceed the maximum representable value');
  return units;
}

export function makeAmount(asset: AssetId, units: bigint): Amount {
  if (typeof units !== 'bigint') throw new InvalidAmountError('Units must be a bigint');
  if (units < 0n) throw new InvalidAmountError('Units must not be negative');
  if (units > MAX_UNITS) throw new InvalidAmountError('Units exceed the maximum representable value');
  return { asset, units };
}

export function toWire(amount: Amount): WireAmount {
  return { asset: amount.asset, units: amount.units.toString(10) };
}

export function fromWire(wire: { asset: AssetId; units: unknown }): Amount {
  return makeAmount(wire.asset, parseUnits(wire.units));
}

/** Convert a human decimal string such as "1.50" into smallest units using the registry's decimals. No rounding: too many fractional digits is an error. */
export function parseDecimal(asset: AssetId, value: unknown, registry: AssetRegistry): Amount {
  if (typeof value !== 'string') throw new InvalidAmountError('Amount must be a string');
  if (!DECIMAL_STRING.test(value)) throw new InvalidAmountError('Amount must be a non-negative decimal string');
  const decimals = registry.decimalsOf(asset);
  const [whole = '0', fraction = ''] = value.split('.');
  if (fraction.length > decimals) {
    throw new InvalidAmountError(`Too many decimal places (max ${decimals}) for ${assetKey(asset)}`);
  }
  const units = BigInt(whole + fraction.padEnd(decimals, '0'));
  return makeAmount(asset, units);
}

/** Exact decimal string for display, e.g. 150n of USD => "1.50". */
export function formatDecimal(amount: Amount, registry: AssetRegistry): string {
  const decimals = registry.decimalsOf(amount.asset);
  if (decimals === 0) return amount.units.toString(10);
  const digits = amount.units.toString(10).padStart(decimals + 1, '0');
  return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

function assertSameAsset(a: Amount, b: Amount): void {
  if (assetKey(a.asset) !== assetKey(b.asset)) {
    throw new AssetMismatchError(`Cannot combine ${assetKey(a.asset)} with ${assetKey(b.asset)}`);
  }
}

export function add(a: Amount, b: Amount): Amount {
  assertSameAsset(a, b);
  return makeAmount(a.asset, a.units + b.units);
}

export function subtract(a: Amount, b: Amount): Amount {
  assertSameAsset(a, b);
  if (b.units > a.units) throw new InvalidAmountError('Subtraction would be negative');
  return makeAmount(a.asset, a.units - b.units);
}
