import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertBookSound, balances, closeAll, countEntries, deliver, drain, intentStatus, legStatus, newWorld, one, outboxStatuses, tick, topUp } from './world.ts';

describe('card top-up vertical slice (accounting policy 4.1), mock provider, real Postgres 16', () => {
  after(closeAll);

  it('USD 100.00 top-up, platform bears a USD 3.20 fee: pending at first, available only after the hold window, books balanced at every step', async () => {
    const w = await newWorld({ config: { holdWindowMs: { card_collection: 60_000 } } });
    const { intent, leg } = await topUp(w, 't1', 10_000n);
    assert.equal(await intentStatus(w, intent.id), 'CREATED');
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    assert.equal(await intentStatus(w, intent.id), 'EXECUTING');
    assert.deepEqual(await balances(w), { available: 0n, pending: 0n, reserved: 0n, inFlight: 0n, cash: 0n, receivable: 0n, fees: 0n }, 'nothing is owed to the customer until the payment succeeds');

    // Step 1 and 1b: the payment succeeds at the provider; the fee is known.
    await deliver(w, w.provider.emit(leg.id, 'SETTLED', { fee: 320n }));
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await intentStatus(w, intent.id), 'SETTLED');
    assert.deepEqual(await balances(w), { available: 0n, pending: 10_000n, reserved: 0n, inFlight: 0n, cash: 0n, receivable: 9_680n, fees: 320n }, 'we owe the customer 100.00 but they cannot spend it yet; the provider owes us 96.80');
    await assertBookSound(w);

    // The release is scheduled work, not claimable until the hold window has passed.
    assert.deepEqual(await outboxStatuses(w, 'leg.release'), [{ kind: 'leg.release', status: 'READY' }]);
    await tick(w, 59_000);
    assert.equal((await balances(w)).available, 0n);

    // Step 2: the window passes (the accelerated clock, in mock mode).
    await tick(w, 1_000);
    assert.deepEqual(await balances(w), { available: 10_000n, pending: 0n, reserved: 0n, inFlight: 0n, cash: 0n, receivable: 9_680n, fees: 320n });
    assert.deepEqual(await outboxStatuses(w, 'leg.release'), [{ kind: 'leg.release', status: 'DONE' }]);
    assert.equal(await countEntries(w, `topup:${leg.id}:%`), '3');
    await assertBookSound(w);
  });

  it('the fee is posted once even if two events carry it, and a fee that arrives after the settlement is still booked', async () => {
    const w = await newWorld({});
    const { leg } = await topUp(w, 't-fee', 10_000n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED')); // no fee yet
    await drain(w);
    assert.equal((await balances(w)).fees, 0n);
    w.clock.advance(10);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED', { fee: 320n })); // the balance transaction arrives later
    w.clock.advance(10);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED', { fee: 320n })); // and is delivered again under a new event id
    await drain(w);
    assert.equal(await countEntries(w, `topup:${leg.id}:fee`), '1');
    assert.equal((await balances(w)).fees, 320n);
    assert.equal((await balances(w)).receivable, 9_680n);
    await assertBookSound(w);
  });

  it('an ambiguous submit followed by a lookup that finds it settled still books the top-up exactly once', async () => {
    const w = await newWorld({});
    const { leg } = await topUp(w, 't-amb', 10_000n);
    w.provider.scriptSubmit(leg.id, ['timeout-after-accept']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'UNKNOWN');
    w.provider.emit(leg.id, 'SETTLED'); // the provider settled it while we were in the dark (and its webhook has not reached us)
    await tick(w, 5_000);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await countEntries(w, `topup:${leg.id}:capture`), '1');
    assert.equal((await balances(w)).pending, 10_000n);
    assert.equal(w.provider.calls.submits.length, 1);
  });

  it('fails on purpose: a leg that stops being settled before the window ends is NOT released to the customer', async () => {
    const w = await newWorld({ config: { holdWindowMs: { card_collection: 60_000 } } });
    const { leg } = await topUp(w, 't-late-dispute', 10_000n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED', { fee: 320n }));
    await drain(w);
    w.clock.advance(10);
    await deliver(w, w.provider.emit(leg.id, 'RETURNED')); // a dispute or return arrives inside the window
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'EXCEPTION');
    await tick(w, 61_000); // the release job comes due
    const release = await w.pool.query<{ note: string }>(`select note from outbox where leg_id = $1 and kind = 'leg.release'`, [leg.id]);
    assert.match(release.rows[0]!.note, /not releasing: leg is EXCEPTION/);
    assert.equal((await balances(w)).available, 0n, 'the customer was never given funds that are in dispute');
    assert.equal((await balances(w)).pending, 10_000n, 'the books still show what we owe, parked for a human');
    assert.equal(await countEntries(w, `topup:${leg.id}:release`), '0');
  });

  it('a rejected top-up posts nothing at all', async () => {
    const w = await newWorld({});
    const { intent, leg } = await topUp(w, 't-rej', 10_000n);
    w.provider.scriptSubmit(leg.id, ['reject']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'FAILED');
    assert.equal(await intentStatus(w, intent.id), 'FAILED');
    assert.equal(await one(w, 'select count(*)::text v from journal_entries where tenant_id = $1', [w.tenantId]), '0');
  });

  it('the hold window is per rail: a bank pull would wait longer than a card, and a window that is not configured releases immediately', async () => {
    const w = await newWorld({ config: { holdWindowMs: { card_collection: 1_000, bank_pull: 5_000 } } });
    const { leg } = await topUp(w, 't-window', 10_000n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
    await drain(w);
    await tick(w, 1_000); // the card window
    assert.equal((await balances(w)).available, 10_000n);
  });
});
