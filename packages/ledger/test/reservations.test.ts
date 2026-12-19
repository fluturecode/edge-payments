import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getBalance, postEntry, reserveFunds, settleReservation, verifyBalances, withTenant } from '../src/index.ts';
import { count, createTestDb, fund, prng, rejects, seedTenant, usd, type TestDb, type Wallet } from './helpers.ts';

describe('reservations: the ledger is the source of truth (real Postgres 16)', () => {
  let db: TestDb;
  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await db.close();
  });

  const reserve = (w: Wallet, key: string, units: bigint) =>
    withTenant(db.pool, w.tenantId, (tx) =>
      reserveFunds(tx, { tenantId: w.tenantId, idempotencyKey: key, available: w.available, reserved: w.reserved, amount: usd(units), evidence: 'mock' }),
    );

  const heldTotal = async (w: Wallet): Promise<bigint> => {
    const { rows } = await db.pool.query<{ held: string }>(
      `select coalesce(sum(l.units), 0)::text held
         from reservations r
         join journal_lines l on l.entry_id = r.hold_entry_id and l.account_id = r.reserved_account and l.side = 'credit'
        where r.tenant_id = $1 and r.status = 'held'`,
      [w.tenantId],
    );
    return BigInt(rows[0]!.held);
  };

  it('a hold moves available to reserved; release returns it; consume sends it to payout in flight', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 10000n, 'r-fund');
    const hold = await reserve(w, 'r-hold-1', 4000n);
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.available), 6000n);
      assert.equal(await getBalance(tx, w.reserved), 4000n);
    });

    await withTenant(db.pool, w.tenantId, (tx) =>
      settleReservation(tx, { tenantId: w.tenantId, reservationId: hold.reservationId, idempotencyKey: 'r-rel-1', outcome: 'released' }),
    );
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.available), 10000n);
      assert.equal(await getBalance(tx, w.reserved), 0n);
    });

    const hold2 = await reserve(w, 'r-hold-2', 2500n);
    await withTenant(db.pool, w.tenantId, (tx) =>
      settleReservation(tx, { tenantId: w.tenantId, reservationId: hold2.reservationId, idempotencyKey: 'r-con-2', outcome: 'consumed', destination: w.inFlight }),
    );
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.available), 7500n);
      assert.equal(await getBalance(tx, w.reserved), 0n);
      assert.equal(await getBalance(tx, w.inFlight), 2500n);
      assert.deepEqual(await verifyBalances(tx, w.tenantId), []);
    });
  });

  it('the reservations table stores no amount of its own', async () => {
    const { rows } = await db.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'reservations' and table_schema = 'public'`,
    );
    const names = rows.map((r) => r.column_name);
    assert.ok(!names.some((n) => /unit|amount|balance/.test(n)), `unexpected amount column in ${names.join(', ')}`);
  });

  it('replaying a reservation with the same key returns the same hold and reserves once', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 3000n, 'rr-fund');
    const first = await reserve(w, 'rr-hold', 1000n);
    const second = await reserve(w, 'rr-hold', 1000n);
    assert.equal(second.replayed, true);
    assert.equal(second.reservationId, first.reservationId);
    assert.equal(await heldTotal(w), 1000n);
  });

  it('refuses to reserve more than is available', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 1000n, 'over-fund');
    await rejects(reserve(w, 'over-hold', 1001n), /check constraint/);
    assert.equal(await heldTotal(w), 0n);
  });

  it('20 concurrent reserves against a balance that fits 5 succeed exactly 5 times', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 5000n, 'conc-fund');
    const attempts = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => reserve(w, `conc-${i}`, 1000n)));
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 5);
    for (const a of attempts) {
      if (a.status === 'rejected') assert.match((a.reason as Error).message, /check constraint/);
    }
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.available), 0n);
      assert.equal(await getBalance(tx, w.reserved), 5000n);
      assert.deepEqual(await verifyBalances(tx, w.tenantId), []);
    });
    assert.equal(await count(db.pool, `select count(*) n from reservations where tenant_id = $1 and status = 'held'`, [w.tenantId]), 5);
    assert.equal(await heldTotal(w), 5000n);
  });

  it('a settled reservation cannot be settled again, but a replay of the same settlement is a no-op', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 2000n, 's-fund');
    const hold = await reserve(w, 's-hold', 2000n);
    const settle = (key: string) =>
      withTenant(db.pool, w.tenantId, (tx) =>
        settleReservation(tx, { tenantId: w.tenantId, reservationId: hold.reservationId, idempotencyKey: key, outcome: 'released' }),
      );
    const first = await settle('s-rel');
    const replay = await settle('s-rel');
    assert.equal(replay.replayed, true);
    assert.equal(replay.entryId, first.entryId);
    await rejects(settle('s-rel-other'), /already released/);
  });

  it('consuming needs a destination account', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 1000n, 'd-fund');
    const hold = await reserve(w, 'd-hold', 1000n);
    await rejects(
      withTenant(db.pool, w.tenantId, (tx) =>
        tx.query(`select * from settle_reservation($1, $2, 'd-con', 'consumed', null)`, [w.tenantId, hold.reservationId]),
      ),
      /destination account/,
    );
  });

  it('refuses to move money into the reserved pool outside reserve_funds (the pool must equal its holds)', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 1000n, 'bypass-fund');
    await rejects(
      withTenant(db.pool, w.tenantId, (tx) =>
        postEntry(tx, {
          tenantId: w.tenantId,
          idempotencyKey: 'bypass',
          reference: 'direct write into the reserved pool',
          evidence: 'mock',
          lines: [
            { account: w.available, side: 'debit', amount: usd(500n) },
            { account: w.reserved, side: 'credit', amount: usd(500n) },
          ],
        }),
      ),
      /reserved pool/,
    );
    await withTenant(db.pool, w.tenantId, async (tx) => assert.equal(await getBalance(tx, w.reserved), 0n));
  });

  it('after 200 random holds, releases and consumes the pool always equals the held reservations', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 100_000n, 'prop-fund');
    const rand = prng(20261219);
    const held: string[] = [];
    let step = 0;
    let rejected = 0;
    for (let i = 0; i < 200; i++) {
      const roll = rand();
      step += 1;
      try {
        if (roll < 0.5 || held.length === 0) {
          const units = BigInt(1 + Math.floor(rand() * 9000));
          const r = await reserve(w, `prop-hold-${step}`, units);
          held.push(r.reservationId);
        } else {
          const idx = Math.floor(rand() * held.length);
          const id = held.splice(idx, 1)[0]!;
          await withTenant(db.pool, w.tenantId, (tx) =>
            roll < 0.8
              ? settleReservation(tx, { tenantId: w.tenantId, reservationId: id, idempotencyKey: `prop-set-${step}`, outcome: 'released' })
              : settleReservation(tx, { tenantId: w.tenantId, reservationId: id, idempotencyKey: `prop-set-${step}`, outcome: 'consumed', destination: w.inFlight }),
          );
        }
      } catch (error) {
        rejected += 1;
        assert.match((error as Error).message, /check constraint/); // only overdraft may fail
      }
      await withTenant(db.pool, w.tenantId, async (tx) => {
        assert.equal(await getBalance(tx, w.reserved), await heldTotal(w), `pool disagrees with holds at step ${step}`);
        assert.deepEqual(await verifyBalances(tx, w.tenantId), []);
      });
    }
    assert.ok(rejected < 200);
    // Money is conserved: available + reserved + in flight equals what was funded.
    await withTenant(db.pool, w.tenantId, async (tx) => {
      const total = (await getBalance(tx, w.available)) + (await getBalance(tx, w.reserved)) + (await getBalance(tx, w.inFlight));
      assert.equal(total, 100_000n);
    });
  });
});
