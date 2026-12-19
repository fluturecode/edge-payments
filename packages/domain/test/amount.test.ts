import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AssetMismatchError,
  InvalidAmountError,
  MAX_UNITS,
  MOCK_USDC,
  MOCK_WEI,
  UnknownAssetError,
  USD,
  EUR,
  add,
  createAssetRegistry,
  defaultAssetRegistry as registry,
  formatDecimal,
  fromWire,
  makeAmount,
  parseDecimal,
  parseUnits,
  subtract,
  toWire,
} from '../src/index.ts';

describe('parseUnits (wire strings)', () => {
  it('accepts plain non-negative integer strings', () => {
    assert.equal(parseUnits('0'), 0n);
    assert.equal(parseUnits('10000'), 10000n);
  });

  it('rejects floats, exponents, signs, spaces, leading zeros and non-strings', () => {
    for (const bad of ['1e3', '-1', '+1', '01', '1.', '.5', '1.5', '', ' 1', '1 ', '1,000', '0x10', 'NaN']) {
      assert.throws(() => parseUnits(bad), InvalidAmountError, `should reject ${JSON.stringify(bad)}`);
    }
    for (const bad of [1, 1.5, null, undefined, {}, 10n]) {
      assert.throws(() => parseUnits(bad), InvalidAmountError);
    }
  });

  it('accepts the maximum value and rejects one more', () => {
    assert.equal(parseUnits(MAX_UNITS.toString()), MAX_UNITS);
    assert.throws(() => parseUnits((MAX_UNITS + 1n).toString()), InvalidAmountError);
  });
});

describe('large 18-decimal amounts (why bigint columns are not enough)', () => {
  it('round-trips an amount well above the 64-bit limit exactly', () => {
    const int64Max = 9_223_372_036_854_775_807n; // about 9.22 tokens at 18 decimals
    const amount = parseDecimal(MOCK_WEI, '100.000000000000000001', registry);
    assert.ok(amount.units > int64Max);
    assert.equal(amount.units, 100_000_000_000_000_000_001n);
    assert.equal(formatDecimal(amount, registry), '100.000000000000000001');
    assert.deepEqual(fromWire(toWire(amount)), amount);
  });
});

describe('parseDecimal / formatDecimal', () => {
  it('converts using the registry decimals', () => {
    assert.equal(parseDecimal(USD, '100.00', registry).units, 10000n);
    assert.equal(parseDecimal(USD, '1.5', registry).units, 150n);
    assert.equal(parseDecimal(MOCK_USDC, '1.5', registry).units, 1_500_000n);
    assert.equal(formatDecimal(makeAmount(USD, 150n), registry), '1.50');
    assert.equal(formatDecimal(makeAmount(USD, 5n), registry), '0.05');
    assert.equal(formatDecimal(makeAmount(USD, 0n), registry), '0.00');
  });

  it('refuses to round: too many decimal places is an error', () => {
    assert.throws(() => parseDecimal(USD, '1.005', registry), InvalidAmountError);
    assert.throws(() => parseDecimal(MOCK_USDC, '0.0000001', registry), InvalidAmountError);
  });

  it('rejects malformed decimal strings', () => {
    for (const bad of ['', '-1.00', '1e2', '.5', '1.', ' 1.00', '1,00', 'abc']) {
      assert.throws(() => parseDecimal(USD, bad, registry), InvalidAmountError, JSON.stringify(bad));
    }
  });
});

describe('arithmetic is per asset', () => {
  it('adds and subtracts within one asset', () => {
    const a = makeAmount(USD, 10000n);
    const b = makeAmount(USD, 320n);
    assert.equal(add(a, b).units, 10320n);
    assert.equal(subtract(a, b).units, 9680n);
  });

  it('refuses to combine different assets even when the numbers are equal', () => {
    assert.throws(() => add(makeAmount(USD, 100n), makeAmount(EUR, 100n)), AssetMismatchError);
    assert.throws(() => add(makeAmount(MOCK_USDC, 100n), makeAmount(USD, 100n)), AssetMismatchError);
  });

  it('refuses negative results and overflow past the maximum', () => {
    assert.throws(() => subtract(makeAmount(USD, 1n), makeAmount(USD, 2n)), InvalidAmountError);
    assert.throws(() => add(makeAmount(USD, MAX_UNITS), makeAmount(USD, 1n)), InvalidAmountError);
  });
});

describe('asset registry fails closed', () => {
  it('rejects unregistered assets', () => {
    const other = { kind: 'token', symbol: 'X', network: 'mock', chainId: 'mock-1', decimals: 6 } as const;
    assert.throws(() => registry.decimalsOf(other), UnknownAssetError);
    assert.throws(() => parseDecimal({ kind: 'fiat', code: 'JPY' }, '1', registry), UnknownAssetError);
  });

  it('rejects a token whose declared decimals disagree with the registry', () => {
    const lying = { ...MOCK_USDC, decimals: 18 } as const;
    // same key as MOCK_USDC, but declared decimals differ from the registered 6
    assert.throws(() => registry.decimalsOf(lying), UnknownAssetError);
  });

  it('rejects registering an asset with invalid decimals', () => {
    assert.throws(
      () => createAssetRegistry([{ kind: 'token', symbol: 'Y', network: 'mock', chainId: 'mock-1', decimals: 99 }]),
      UnknownAssetError,
    );
  });
});
