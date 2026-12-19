import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeAmount, USD } from '@edge-payments/domain';
import { isRejection, type SubmitRequest } from '@edge-payments/provider-contracts';
import { duplicated, MockProvider, replay, reversed, SIGNATURE_HEADER, tampered } from '../src/index.ts';

const clock = { t: new Date('2026-06-01T12:00:00.000Z'), now() { return new Date(this.t); } };
const req = (reference: string, units = 2_500n): SubmitRequest => ({ reference, idempotencyKey: reference, kind: 'local_payout', amount: makeAmount(USD, units) });

describe('mock provider', () => {
  it('says what it is: evidence is always mock', () => {
    const p = new MockProvider({ clock });
    assert.equal(p.capability().evidence, 'mock');
    assert.equal(p.capability().provider, 'mock');
  });

  it('accepts a request, and a repeat of the same request returns the original answer without creating a second payment', async () => {
    const p = new MockProvider({ clock });
    const first = await p.submit(req('leg-1'));
    const again = await p.submit(req('leg-1'));
    assert.deepEqual(first, again);
    assert.equal(p.paymentsHeld(), 1);
    assert.equal(p.calls.submits.length, 2, 'the provider was asked twice but holds one payment');
  });

  it('the same idempotency key with a different request is refused and creates nothing', async () => {
    const p = new MockProvider({ clock });
    await p.submit(req('leg-1', 2_500n));
    const conflict = await p.submit({ ...req('leg-1', 9_999n) });
    assert.equal(conflict.outcome, 'rejected');
    assert.equal(p.paymentsHeld(), 1);
  });

  it('timeout-after-accept: the caller is told "unknown", but the provider really holds the payment, and a retry does not pay twice', async () => {
    const p = new MockProvider({ clock });
    p.scriptSubmit('leg-1', ['timeout-after-accept']);
    const result = await p.submit(req('leg-1'));
    assert.equal(result.outcome, 'unknown');
    assert.equal(p.paymentsHeld(), 1, 'the provider had accepted');
    assert.deepEqual(await p.lookup({ reference: 'leg-1' }), { state: 'found', providerRef: 'mockpay_1', status: 'SUBMITTED' });
    const retry = await p.submit(req('leg-1'));
    assert.deepEqual(retry, { outcome: 'accepted', providerRef: 'mockpay_1', status: 'SUBMITTED' });
    assert.equal(p.paymentsHeld(), 1);
  });

  it('timeout-before-accept: "unknown" to the caller, and the provider holds nothing; lookup finds nothing', async () => {
    const p = new MockProvider({ clock });
    p.scriptSubmit('leg-1', ['timeout-before-accept']);
    assert.equal((await p.submit(req('leg-1'))).outcome, 'unknown');
    assert.equal(p.paymentsHeld(), 0);
    assert.deepEqual(await p.lookup({ reference: 'leg-1' }), { state: 'not_found' });
  });

  it('only "unavailable" claims it is safe to retry; a plain rejection does not', async () => {
    const p = new MockProvider({ clock });
    p.scriptSubmit('a', ['unavailable']);
    p.scriptSubmit('b', ['reject']);
    assert.deepEqual(await p.submit(req('a')), { outcome: 'rejected', reason: 'the mock provider is unavailable (connection refused)', safeToRetry: true });
    const rejected = await p.submit(req('b'));
    assert.ok(rejected.outcome === 'rejected' && rejected.safeToRetry === false);
    assert.equal(p.paymentsHeld(), 0);
  });

  it('lookup can be made inconclusive (hidden or unavailable) and then tells the truth', async () => {
    const p = new MockProvider({ clock });
    await p.submit(req('leg-1'));
    p.scriptLookup('leg-1', ['hide', 'unavailable']);
    assert.deepEqual(await p.lookup({ reference: 'leg-1' }), { state: 'not_found' });
    assert.equal((await p.lookup({ reference: 'leg-1' })).state, 'unavailable');
    assert.equal((await p.lookup({ reference: 'leg-1' })).state, 'found');
  });

  describe('webhooks', () => {
    it('an emitted event verifies, and maps to one canonical event with our reference, the provider reference, status and fee', async () => {
      const p = new MockProvider({ clock });
      await p.submit(req('leg-1'));
      const d = p.emit('leg-1', 'SETTLED', { fee: 320n });
      const verified = p.verifyWebhook(d.raw, d.headers);
      assert.ok(!isRejection(verified));
      assert.deepEqual(p.mapEvent(verified), [
        { eventId: d.eventId, reference: 'leg-1', providerRef: 'mockpay_1', status: 'SETTLED', occurredAt: '2026-06-01T12:00:00.000Z', fee: '320' },
      ]);
      assert.equal(p.statusOf('leg-1'), 'SETTLED');
    });

    it('a body changed by one byte is rejected, a missing or malformed signature is rejected, and another provider’s secret does not verify', async () => {
      const p = new MockProvider({ clock });
      await p.submit(req('leg-1'));
      const d = p.emit('leg-1', 'SETTLED');
      assert.deepEqual(p.verifyWebhook(tampered(d).raw, d.headers), { rejected: true, reason: 'bad_signature' });
      assert.deepEqual(p.verifyWebhook(d.raw, {}), { rejected: true, reason: 'missing_signature' });
      assert.deepEqual(p.verifyWebhook(d.raw, { [SIGNATURE_HEADER]: 'nonsense' }), { rejected: true, reason: 'malformed' });
      const stranger = new MockProvider({ clock });
      assert.deepEqual(stranger.verifyWebhook(d.raw, d.headers), { rejected: true, reason: 'bad_signature' });
    });

    it('a correctly signed but stale event is rejected (replay protection), and one inside the tolerance is accepted', async () => {
      const p = new MockProvider({ clock });
      await p.submit(req('leg-1'));
      const d = p.emit('leg-1', 'SETTLED');
      const old = { [SIGNATURE_HEADER]: p.signAt(d.raw, new Date(clock.now().getTime() - 301_000)) };
      assert.deepEqual(p.verifyWebhook(d.raw, old), { rejected: true, reason: 'stale_timestamp' });
      const recent = { [SIGNATURE_HEADER]: p.signAt(d.raw, new Date(clock.now().getTime() - 299_000)) };
      assert.ok(!isRejection(p.verifyWebhook(d.raw, recent)));
    });

    it('the replayer duplicates and reverses deliveries and sends them in the order given', async () => {
      const p = new MockProvider({ clock });
      await p.submit(req('leg-1'));
      const pending = p.emit('leg-1', 'PENDING');
      const settled = p.emit('leg-1', 'SETTLED');
      const order = await replay(duplicated(reversed([pending, settled])), async (d) => d.eventId);
      assert.deepEqual(order, [settled.eventId, settled.eventId, pending.eventId, pending.eventId]);
    });

    it('an event for a payment the provider does not hold is an error in the test, not a silent no-op', () => {
      const p = new MockProvider({ clock });
      assert.throws(() => p.emit('nope', 'SETTLED'), /holds no payment/);
    });
  });
});
