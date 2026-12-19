import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ContractError } from '@edge-payments/provider-contracts';
import { MockProvider } from '@edge-payments/providers-mock';
import { SimulatedCrash, type Deps } from '@edge-payments/orchestration';
import { createMockSlice } from '../src/index.ts';
import { assertBookSound, balances, closeAll, countEntries, deliver, drain, intentStatus, legStatus, newWorld, one, outboxStatuses, payout, tick, usd } from './world.ts';

describe('payout vertical slice, mock provider, real Postgres 16 (ADR-003 validating tests)', () => {
  after(closeAll);

  it('happy path: hold, submit through the outbox, accepted, settled by webhook; the books balance at every step', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'p1', 2_500n);

    // The request only recorded intent: funds are held, the provider has not been contacted.
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 2_500n, inFlight: 0n, cash: 0n, receivable: 10_000n, fees: 0n });
    assert.equal(w.provider.calls.submits.length, 0);
    assert.equal(await legStatus(w, leg.id), 'PLANNED');
    assert.equal(await intentStatus(w, intent.id), 'RESERVED');
    assert.deepEqual(await outboxStatuses(w), [{ kind: 'leg.submit', status: 'READY' }]);
    await assertBookSound(w);

    await drain(w);
    assert.equal(w.provider.calls.submits.length, 1);
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    assert.equal(await intentStatus(w, intent.id), 'EXECUTING');
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 2_500n, cash: 0n, receivable: 10_000n, fees: 0n });

    assert.deepEqual(await deliver(w, w.provider.emit(leg.id, 'SETTLED')), { accepted: true, duplicate: false, eventId: 'evt_mock_1' });
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await intentStatus(w, intent.id), 'SETTLED');
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 0n, cash: -2_500n, receivable: 10_000n, fees: 0n });
    await assertBookSound(w);

    // Evidence is labelled on everything, and it is true: this ran against the mock.
    assert.equal(await one(w, `select count(*)::text v from journal_entries where tenant_id = $1 and evidence <> 'mock'`, [w.tenantId]), '0');
    assert.equal(await one(w, 'select evidence::text v from legs where id = $1', [leg.id]), 'mock');
  });

  it('asking twice with the same key holds the funds once and creates one leg; the same key with another amount is an error', async () => {
    const w = await newWorld({ funds: 10_000n });
    const first = await payout(w, 'dup', 2_500n);
    const again = await payout(w, 'dup', 2_500n);
    assert.equal(again.replayed, true);
    assert.equal(again.leg.id, first.leg.id);
    assert.equal((await balances(w)).reserved, 2_500n);
    assert.equal((await outboxStatuses(w)).length, 1);
    await assert.rejects(payout(w, 'dup', 2_600n), /different request|already/);
    assert.equal((await balances(w)).reserved, 2_500n);
  });

  it('fails on purpose: a payout larger than the spendable balance is refused and leaves no intent, leg, hold or outbox row', async () => {
    const w = await newWorld({ funds: 1_000n });
    await assert.rejects(payout(w, 'too-big', 5_000n), /check constraint|negative|violates/);
    assert.equal(await one(w, 'select count(*)::text v from intents where tenant_id = $1', [w.tenantId]), '0');
    assert.equal(await one(w, 'select count(*)::text v from legs where tenant_id = $1', [w.tenantId]), '0');
    assert.equal((await outboxStatuses(w)).length, 0);
    assert.equal((await balances(w)).available, 1_000n);
  });

  it('fails on purpose: an unknown provider is refused before any funds are held', async () => {
    const w = await newWorld({ funds: 10_000n });
    await assert.rejects(payout(w, 'nope', 100n, { provider: 'unheard-of' }), (e: unknown) => e instanceof ContractError && e.code === 'UnsupportedRail');
    assert.equal((await balances(w)).available, 10_000n);
  });

  it('a provider rejection fails the leg and returns the funds', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'rej', 2_500n);
    w.provider.scriptSubmit(leg.id, ['reject']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'FAILED');
    assert.equal(await intentStatus(w, intent.id), 'FAILED');
    assert.deepEqual(await balances(w), { available: 10_000n, pending: 0n, reserved: 0n, inFlight: 0n, cash: 0n, receivable: 10_000n, fees: 0n });
    assert.equal(w.provider.paymentsHeld(), 0);
    await assertBookSound(w);
  });

  it('a request the provider proves it never received is retried with the same key, and pays once', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'unavail', 2_500n);
    w.provider.scriptSubmit(leg.id, ['unavailable']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'PLANNED', 'back to PLANNED, waiting to retry');
    assert.equal(await intentStatus(w, intent.id), 'RESERVED');
    assert.equal((await balances(w)).reserved, 2_500n);
    await tick(w, 1_000); // the first backoff
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    assert.equal(w.provider.calls.submits.length, 2);
    assert.ok(w.provider.calls.submits.every((s) => s.idempotencyKey === leg.id), 'every attempt carried the same idempotency key');
    assert.equal(w.provider.paymentsHeld(), 1);
  });

  it('ADR-003 #1: the provider times out AFTER accepting. The leg is UNKNOWN, a lookup resolves it, and the provider received exactly one request', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'ambiguous', 2_500n);
    w.provider.scriptSubmit(leg.id, ['timeout-after-accept']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'UNKNOWN');
    assert.equal(await intentStatus(w, intent.id), 'EXECUTING');
    assert.equal((await balances(w)).reserved, 2_500n, 'funds stay held while the outcome is unknown');
    assert.equal(w.provider.paymentsHeld(), 1);

    await tick(w, 5_000); // the lookup becomes due
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    assert.equal(w.provider.calls.submits.length, 1, 'the request was never resent');
    assert.equal(w.provider.calls.lookups.length, 1);
    assert.equal(w.provider.paymentsHeld(), 1);
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 2_500n, cash: 0n, receivable: 10_000n, fees: 0n });
    await assertBookSound(w);
  });

  it('ADR-003 #1 (the harder form): the worker DIES after the provider accepted and before it wrote anything down. The next worker finds SUBMITTING, treats it as unknown, looks it up, and never resends', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'crash', 2_500n);
    const crashing: Deps = { ...w.deps, afterSubmit: () => { throw new SimulatedCrash('kill -9 right after the provider answered'); } };
    await assert.rejects(drain({ ...w, deps: crashing }), SimulatedCrash);

    // What the database shows after the "process" died: the durable marker, and a lease nobody will release.
    assert.equal(await legStatus(w, leg.id), 'SUBMITTING');
    assert.deepEqual(await outboxStatuses(w), [{ kind: 'leg.submit', status: 'LEASED' }]);
    assert.equal(w.provider.paymentsHeld(), 1, 'the provider really did accept');
    assert.equal((await balances(w)).reserved, 2_500n);

    await drain(w); // nothing: the dead worker's lease has not expired yet
    assert.equal(await legStatus(w, leg.id), 'SUBMITTING');

    w.clock.advance(31_000); // the lease expires
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    assert.equal(await intentStatus(w, intent.id), 'EXECUTING');
    assert.equal(w.provider.calls.submits.length, 1, 'a second worker took over, and still the provider was asked once');
    assert.equal(w.provider.paymentsHeld(), 1);
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 2_500n, cash: 0n, receivable: 10_000n, fees: 0n });
    await assertBookSound(w);
  });

  it('ADR-003 #5: the request was lost on the way and every lookup comes back empty. After N inconclusive lookups the leg is EXCEPTION, the funds stay held, and nothing is ever resubmitted', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'lost', 2_500n);
    w.provider.scriptSubmit(leg.id, ['timeout-before-accept']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'UNKNOWN');
    for (let i = 0; i < 3; i += 1) await tick(w, 5_000);
    assert.equal(await legStatus(w, leg.id), 'EXCEPTION');
    assert.equal(await intentStatus(w, intent.id), 'EXCEPTION');
    assert.equal(w.provider.calls.lookups.length, 3);
    assert.equal(w.provider.calls.submits.length, 1, 'never resubmitted');
    assert.equal(w.provider.paymentsHeld(), 0);
    assert.equal(await one(w, 'select inconclusive_lookups::text v from legs where id = $1', [leg.id]), '3');
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 2_500n, inFlight: 0n, cash: 0n, receivable: 10_000n, fees: 0n }, 'funds untouched, waiting for a human');
    assert.ok((await outboxStatuses(w)).every((r) => r.status === 'DONE'));
    await tick(w, 600_000);
    assert.equal(w.provider.calls.submits.length, 1, 'still nothing resent, however long we wait');
  });

  it('inconclusive means inconclusive: even when the payment DOES exist, three hidden lookups end in EXCEPTION for a human, not a guess', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'hidden', 2_500n);
    w.provider.scriptSubmit(leg.id, ['timeout-after-accept']);
    w.provider.scriptLookup(leg.id, ['hide', 'unavailable', 'hide']);
    await drain(w);
    for (let i = 0; i < 3; i += 1) await tick(w, 5_000);
    assert.equal(await legStatus(w, leg.id), 'EXCEPTION');
    assert.equal(w.provider.paymentsHeld(), 1);
    assert.equal((await balances(w)).reserved, 2_500n);
  });

  it('two inconclusive lookups followed by a real answer still resolve the leg', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'late', 2_500n);
    w.provider.scriptSubmit(leg.id, ['timeout-after-accept']);
    w.provider.scriptLookup(leg.id, ['hide', 'hide']);
    await drain(w);
    for (let i = 0; i < 3; i += 1) await tick(w, 5_000);
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    assert.equal(w.provider.calls.lookups.length, 3);
  });

  it('ADR-003 #6: a provider that is down is retried, never replaced. A second registered provider is never called; when retries run out the leg is canceled and the funds return', async () => {
    const second = new MockProvider({ clock: { now: () => new Date() }, name: 'mock-b' });
    const w = await newWorld({ funds: 10_000n });
    const withSecond = createMockSlice({ clock: w.clock, extraAdapters: [second] });
    w.deps = { ...w.deps, adapters: new Map([...withSecond.deps.adapters.entries(), ['mock', w.provider]]) };
    const { intent, leg } = await payout(w, 'down', 2_500n);
    w.provider.scriptSubmit(leg.id, Array.from({ length: 20 }, () => 'unavailable' as const));
    for (let i = 0; i < 12; i += 1) {
      w.clock.advance(61_000);
      await drain(w);
    }
    assert.equal(await legStatus(w, leg.id), 'CANCELED');
    assert.equal(await intentStatus(w, intent.id), 'CANCELED');
    assert.equal(w.provider.calls.submits.length, 8, 'retried up to the attempt limit');
    assert.equal(second.calls.submits.length + second.calls.lookups.length, 0, 'the other provider was never asked');
    assert.equal(second.paymentsHeld(), 0);
    assert.deepEqual(await balances(w), { available: 10_000n, pending: 0n, reserved: 0n, inFlight: 0n, cash: 0n, receivable: 10_000n, fees: 0n });
    assert.deepEqual((await outboxStatuses(w)).map((r) => r.status), ['DEAD']);
    await assertBookSound(w);
  });

  it('invariant 7: a leg labelled "sandbox" is never carried out by an adapter that provides "mock"; nothing is sent and the funds return', async () => {
    class PretendSandbox extends MockProvider {
      override capability() {
        return { ...super.capability(), evidence: 'sandbox' as const };
      }
    }
    const w = await newWorld({ funds: 10_000n });
    const pretend = new PretendSandbox({ clock: w.clock });
    const real = w.deps;
    w.deps = { ...real, adapters: new Map([['mock', pretend]]) };
    const { leg } = await payout(w, 'label', 2_500n);
    assert.equal(await one(w, 'select evidence::text v from legs where id = $1', [leg.id]), 'sandbox');
    w.deps = real; // configuration changed underneath us: the adapter for "mock" now provides mock evidence
    await drain(w);
    assert.equal(w.provider.calls.submits.length, 0);
    assert.equal(await legStatus(w, leg.id), 'CANCELED');
    assert.equal((await balances(w)).available, 10_000n);
  });

  it('a worker that runs as the restricted `worker` role is enough: the whole slice ran with no administrator rights', async () => {
    const w = await newWorld({});
    const { rows } = await w.pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(`select rolsuper, rolbypassrls from pg_roles where rolname in ('app_rw', 'worker')`);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => !r.rolsuper && !r.rolbypassrls));
  });

  it('events: the same webhook delivered three times causes one state change and one ledger posting', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'dupe', 2_500n);
    await drain(w);
    const settled = w.provider.emit(leg.id, 'SETTLED');
    const results = [await deliver(w, settled), await deliver(w, settled), await deliver(w, settled)];
    assert.deepEqual(results.map((r) => r.accepted && r.duplicate), [false, true, true]);
    assert.equal(await one(w, 'select count(*)::text v from inbox where tenant_id = $1', [w.tenantId]), '1');
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await countEntries(w, `payout:${leg.id}:settle`), '1');
    assert.equal(await one(w, `select count(*)::text v from leg_status_log where leg_id = $1 and to_status = 'SETTLED'`, [leg.id]), '1');
    await assertBookSound(w);
  });

  it('events: two different events that say the same thing still post once (the posting is idempotent on the leg, not only on the event id)', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'same-fact', 2_500n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
    await deliver(w, w.provider.emit(leg.id, 'SETTLED')); // a different event id for the same fact
    await drain(w);
    assert.equal(await countEntries(w, `payout:${leg.id}:settle`), '1');
    const notes = (await w.pool.query<{ note: string }>('select note from inbox where tenant_id = $1', [w.tenantId])).rows.map((r) => r.note).sort();
    assert.deepEqual(notes, ['SUBMITTED -> SETTLED', 'already SETTLED']);
  });

  it('ADR-003 #4: events delivered out of order (settled before pending) end in the right state; the late "pending" is recognised as old', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'order', 2_500n);
    await drain(w);
    const pending = w.provider.emit(leg.id, 'PENDING');
    const settled = w.provider.emit(leg.id, 'SETTLED');
    await deliver(w, settled);
    w.clock.advance(10); // the "settled" event arrived first
    await deliver(w, pending);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await countEntries(w, `payout:${leg.id}:settle`), '1');
    const notes = await w.pool.query<{ status: string; note: string }>(`select status::text, note from inbox where tenant_id = $1 order by received_at, id`, [w.tenantId]);
    assert.ok(notes.rows.every((r) => r.status === 'DONE'));
    assert.ok(notes.rows.some((r) => /ignored as out of order/.test(r.note)));
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 0n, cash: -2_500n, receivable: 10_000n, fees: 0n });
  });

  it('events: delivered in the natural order (pending, then settled) reaches the same final state and the same books', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'natural', 2_500n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'PENDING'));
    w.clock.advance(10);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await one(w, `select count(*)::text v from leg_status_log where leg_id = $1 and to_status = 'PENDING'`, [leg.id]), '1');
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 0n, cash: -2_500n, receivable: 10_000n, fees: 0n });
  });

  it('events: a webhook that races ahead of our own bookkeeping is parked until the leg has recorded its submit outcome, then applied', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'race', 2_500n);
    let parkedNote = '';
    w.deps = {
      ...w.deps,
      afterSubmit: async () => {
        // The provider has accepted, and its "settled" webhook arrives before we have written down the answer to our own call.
        await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
        const { processInbox, inboxHandler } = await import('@edge-payments/orchestration');
        await processInbox({ pool: w.pool, clock: w.clock, workerId: 'racer', role: 'worker' }, inboxHandler(w.deps));
        parkedNote = await one(w, 'select note v from inbox where tenant_id = $1', [w.tenantId]);
      },
    };
    await drain(w);
    assert.match(parkedNote, /still SUBMITTING/);
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED');
    await tick(w, 2_000);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await countEntries(w, `payout:${leg.id}:settle`), '1');
    await assertBookSound(w);
  });

  it('events: a settled webhook can resolve an UNKNOWN leg before any lookup does', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'resolve-by-event', 2_500n);
    w.provider.scriptSubmit(leg.id, ['timeout-after-accept']);
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'UNKNOWN');
    await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SETTLED');
    assert.equal(await countEntries(w, `payout:${leg.id}:consume`), '1');
    assert.equal(await countEntries(w, `payout:${leg.id}:settle`), '1');
    await tick(w, 5_000); // the queued lookup finds the leg already resolved and does nothing
    assert.equal(w.provider.calls.lookups.length, 0, 'no lookup was needed');
    assert.deepEqual(await balances(w), { available: 7_500n, pending: 0n, reserved: 0n, inFlight: 0n, cash: -2_500n, receivable: 10_000n, fees: 0n });
  });

  it('fails on purpose: a tampered webhook and a stale one are refused and store nothing', async () => {
    const { tampered } = await import('@edge-payments/providers-mock');
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'forged', 2_500n);
    await drain(w);
    const d = w.provider.emit(leg.id, 'SETTLED');
    assert.deepEqual(await deliver(w, tampered(d)), { accepted: false, reason: 'bad_signature' });
    w.clock.advance(301_000);
    assert.deepEqual(await deliver(w, d), { accepted: false, reason: 'stale_timestamp' });
    assert.equal(await one(w, 'select count(*)::text v from inbox where tenant_id = $1', [w.tenantId]), '0');
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'SUBMITTED', 'nothing changed');
  });

  it('fails on purpose: a provider that contradicts itself (settled, then failed) sends the leg to EXCEPTION and moves no money', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { intent, leg } = await payout(w, 'contradiction', 2_500n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
    await drain(w);
    const before = await balances(w);
    await deliver(w, w.provider.emit(leg.id, 'FAILED'));
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'EXCEPTION');
    assert.equal(await intentStatus(w, intent.id), 'EXCEPTION');
    assert.deepEqual(await balances(w), before);
  });

  it('a reported return is not silently ignored: it sends the leg to EXCEPTION (return handling is not built yet) and moves no money', async () => {
    const w = await newWorld({ funds: 10_000n });
    const { leg } = await payout(w, 'returned', 2_500n);
    await drain(w);
    await deliver(w, w.provider.emit(leg.id, 'SETTLED'));
    await drain(w);
    const before = await balances(w);
    await deliver(w, w.provider.emit(leg.id, 'RETURNED'));
    await drain(w);
    assert.equal(await legStatus(w, leg.id), 'EXCEPTION');
    assert.match(await one(w, 'select status_reason v from legs where id = $1', [leg.id]), /return handling is not built yet/);
    assert.deepEqual(await balances(w), before);
  });

  it('an event that names another tenant’s leg is parked, then given up on: it never touches that leg or its books', async () => {
    const mine = await newWorld({ funds: 10_000n });
    const theirs = await newWorld({ db: mine.db, funds: 10_000n });
    const { leg: theirLeg } = await payout(theirs, 'theirs', 2_500n);
    await drain(theirs);
    const theirBooks = await balances(theirs);

    // My provider (a different instance, so a different signing key) holds a payment whose reference happens to be THEIR leg id,
    // and sends a perfectly valid, correctly signed event about it, which lands in MY inbox.
    await mine.provider.submit({ reference: theirLeg.id, idempotencyKey: 'crossed', kind: 'local_payout', amount: usd(2_500n) });
    const crossed = mine.provider.emit(theirLeg.id, 'SETTLED');
    assert.deepEqual(await deliver(mine, crossed), { accepted: true, duplicate: false, eventId: crossed.eventId });
    for (let i = 0; i < 6; i += 1) {
      mine.clock.advance(2_000);
      await drain(mine, { maxAttempts: 3 });
    }
    const row = await mine.pool.query<{ status: string; note: string }>(`select status::text, note from inbox where tenant_id = $1`, [mine.tenantId]);
    assert.equal(row.rows[0]!.status, 'DEAD');
    assert.match(row.rows[0]!.note, /gave up/);
    assert.equal(await legStatus(theirs, theirLeg.id), 'SUBMITTED', 'the other tenant’s leg was not touched');
    assert.deepEqual(await balances(theirs), theirBooks);
    assert.deepEqual(await balances(mine), { available: 10_000n, pending: 0n, reserved: 0n, inFlight: 0n, cash: 0n, receivable: 10_000n, fees: 0n });
  });

  it('a signed event from someone else’s provider is refused at the door', async () => {
    const mine = await newWorld({ funds: 10_000n });
    const theirs = await newWorld({ db: mine.db, funds: 10_000n });
    const { leg } = await payout(theirs, 'theirs', 2_500n);
    await drain(theirs);
    assert.deepEqual(await deliver(mine, theirs.provider.emit(leg.id, 'SETTLED')), { accepted: false, reason: 'bad_signature' });
  });
});
