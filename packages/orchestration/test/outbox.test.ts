import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { claim, claimOutbox, complete, createLeg, enqueue, inTransaction, ManualClock, markDead, release } from '../src/index.ts';
import { assertRefused, attempt, createTestDb, newLeg, newTenant, rejects, scalar, usd, type TestDb } from './helpers.ts';

describe('outbox: atomic enqueue, leased claims, fencing (real Postgres 16)', () => {
  const T0 = new ManualClock().now();
  let db: TestDb;
  let a: string;
  let b: string;
  const lease = { owner: 'w1', limit: 10, leaseMs: 30_000 };

  before(async () => {
    db = await createTestDb();
    a = await newTenant(db.pool, 'a');
    b = await newTenant(db.pool, 'b');
  });
  after(async () => {
    await db.close();
  });

  const clean = () => db.pool.query('delete from outbox');
  const rowsOf = async (legId: string) => (await db.pool.query<{ status: string; attempts: number; lease_token: string | null; available_at: Date; note: string | null }>('select status, attempts, lease_token, available_at, note from outbox where leg_id = $1', [legId])).rows;

  it('the leg and its outbox row commit together or not at all (the dual-write problem the outbox exists to remove)', async () => {
    const before = await scalar(db.pool, 'select count(*) v from legs where tenant_id = $1', [a]);
    await rejects(
      inTransaction(db.pool, { tenantId: a }, async (tx) => {
        const { leg } = await createLeg(tx, { tenantId: a, requestKey: 'atomic-1', kind: 'local_payout', provider: 'mock', evidence: 'mock', amount: usd(2_500n) });
        await enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 });
        throw new Error('crash after enqueue, before commit');
      }),
      /crash after enqueue/,
    );
    assert.equal(await scalar(db.pool, 'select count(*) v from legs where tenant_id = $1', [a]), before);
    assert.equal(await scalar(db.pool, `select count(*) v from outbox where tenant_id = $1 and leg_id not in (select id from legs)`, [a]), '0');

    await inTransaction(db.pool, { tenantId: a }, async (tx) => {
      const { leg } = await createLeg(tx, { tenantId: a, requestKey: 'atomic-2', kind: 'local_payout', provider: 'mock', evidence: 'mock', amount: usd(2_500n) });
      await enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 });
    });
    assert.equal(await scalar(db.pool, `select count(*) v from outbox o join legs l on l.id = o.leg_id where l.request_key = 'atomic-2'`), '1');
  });

  it('enqueueing the same work twice is a no-op while the first is open, and allowed again once it is done', async () => {
    await clean();
    const leg = await newLeg(db.pool, a);
    const clock = new ManualClock();
    const first = await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
    const second = await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
    assert.deepEqual([first, second], [true, false]);
    assert.equal((await rowsOf(leg.id)).length, 1);

    const [item] = await inTransaction(db.pool, {}, (tx) => claimOutbox(tx, { ...lease, now: clock.now() }));
    await inTransaction(db.pool, {}, (tx) => complete(tx, 'outbox', item!.id, item!.leaseToken, clock.now()));
    assert.equal(await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 })), true);
    assert.equal((await rowsOf(leg.id)).length, 2);
  });

  it('two workers claiming at the same moment never get the same row (SKIP LOCKED: the second does not wait for the first)', async () => {
    await clean();
    const clock = new ManualClock();
    for (let i = 0; i < 6; i += 1) {
      const leg = await newLeg(db.pool, i % 2 ? a : b);
      await inTransaction(db.pool, { tenantId: leg.tenantId }, (tx) => enqueue(tx, { tenantId: leg.tenantId, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
    }
    // Worker 1 claims three rows and has NOT committed yet: those rows are locked.
    const tx1 = await db.pool.connect();
    const tx2 = await db.pool.connect();
    try {
      await tx1.query('begin');
      const first = await claim(tx1, 'outbox', { owner: 'w1', limit: 3, leaseMs: 30_000, now: clock.now() });
      // Worker 2 claims at the same time. With a plain FOR UPDATE it would block until worker 1 finished; with SKIP LOCKED it moves on.
      await tx2.query('begin');
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('worker 2 blocked on worker 1’s locked rows')), 5_000));
      const second = await Promise.race([claim(tx2, 'outbox', { owner: 'w2', limit: 3, leaseMs: 30_000, now: clock.now() }), timeout]);
      await tx1.query('commit');
      await tx2.query('commit');
      const ids = [...first, ...second].map((c) => c.id);
      assert.equal(first.length, 3);
      assert.equal(second.length, 3);
      assert.equal(new Set(ids).size, 6, 'a row was handed to both workers');
    } finally {
      await tx1.query('rollback').catch(() => undefined);
      await tx2.query('rollback').catch(() => undefined);
      tx1.release();
      tx2.release();
    }
  });

  it('eight workers racing over forty rows claim every row exactly once', async () => {
    await clean();
    const clock = new ManualClock();
    const legs = await Promise.all(Array.from({ length: 40 }, () => newLeg(db.pool, a)));
    for (const leg of legs) await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, w) => inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { owner: `w${w}`, limit: 40, leaseMs: 30_000, now: clock.now() }))),
    );
    const ids = results.flat().map((c) => c.id);
    assert.equal(ids.length, 40, 'some rows were never claimed or were claimed twice');
    assert.equal(new Set(ids).size, 40);
  });

  it('a row is not claimable before its available time, and becomes claimable when the clock reaches it', async () => {
    await clean();
    const clock = new ManualClock();
    const leg = await newLeg(db.pool, a);
    await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: new Date(clock.now().getTime() + 5_000) }));
    assert.equal((await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { ...lease, now: clock.now() }))).length, 0);
    clock.advance(5_000);
    assert.equal((await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { ...lease, now: clock.now() }))).length, 1);
  });

  it('a crashed worker’s lease expires: another worker takes the row, and the first can no longer finish it (fencing)', async () => {
    await clean();
    const clock = new ManualClock();
    const leg = await newLeg(db.pool, a);
    await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));

    const [byW1] = await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { owner: 'w1', limit: 1, leaseMs: 30_000, now: clock.now() }));
    assert.equal(byW1!.attempts, 1);

    clock.advance(10_000);
    assert.equal((await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { owner: 'w2', limit: 1, leaseMs: 30_000, now: clock.now() }))).length, 0, 'taken while the lease was still valid');

    clock.advance(21_000); // 31s after w1 claimed: the lease has expired and w1 is presumed dead
    const [byW2] = await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { owner: 'w2', limit: 1, leaseMs: 30_000, now: clock.now() }));
    assert.ok(byW2, 'an expired lease was not reclaimed');
    assert.equal(byW2.id, byW1!.id);
    assert.equal(byW2.attempts, 2);
    assert.notEqual(byW2.leaseToken, byW1!.leaseToken);

    // w1 wakes up and tries to report success with its old token: refused. Nothing changes.
    assert.equal(await inTransaction(db.pool, {}, (tx) => complete(tx, 'outbox', byW1!.id, byW1!.leaseToken, clock.now())), false);
    assert.equal(await inTransaction(db.pool, {}, (tx) => release(tx, 'outbox', byW1!.id, byW1!.leaseToken, clock.now(), clock.now(), 'stale')), false);
    assert.equal(await inTransaction(db.pool, {}, (tx) => markDead(tx, 'outbox', byW1!.id, byW1!.leaseToken, clock.now(), 'stale')), false);
    assert.equal((await rowsOf(leg.id))[0]!.status, 'LEASED');

    assert.equal(await inTransaction(db.pool, {}, (tx) => complete(tx, 'outbox', byW2.id, byW2.leaseToken, clock.now(), 'ok')), true);
    assert.equal((await rowsOf(leg.id))[0]!.status, 'DONE');
  });

  it('release puts a row back with a delay; DONE and DEAD rows are never claimed again', async () => {
    await clean();
    const clock = new ManualClock();
    const [l1, l2, l3] = await Promise.all([newLeg(db.pool, a), newLeg(db.pool, a), newLeg(db.pool, a)]);
    for (const leg of [l1!, l2!, l3!]) await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
    const items = await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { ...lease, now: clock.now() }));
    assert.equal(items.length, 3);
    const byLeg = new Map(items.map((i) => [i.row['leg_id'] as string, i]));
    await inTransaction(db.pool, {}, async (tx) => {
      const retry = byLeg.get(l1!.id)!;
      const done = byLeg.get(l2!.id)!;
      const dead = byLeg.get(l3!.id)!;
      assert.equal(await release(tx, 'outbox', retry.id, retry.leaseToken, clock.now(), new Date(clock.now().getTime() + 4_000), 'try later'), true);
      assert.equal(await complete(tx, 'outbox', done.id, done.leaseToken, clock.now()), true);
      assert.equal(await markDead(tx, 'outbox', dead.id, dead.leaseToken, clock.now(), 'needs a human'), true);
    });
    clock.advance(60_000);
    const later = await inTransaction(db.pool, {}, (tx) => claim(tx, 'outbox', { ...lease, now: clock.now() }));
    assert.deepEqual(later.map((i) => i.row['leg_id']), [l1!.id], 'only the released row should come back');
    assert.equal((await rowsOf(l3!.id))[0]!.status, 'DEAD');
  });

  it('the database refuses an inconsistent lease: LEASED without a token, or a token on a row that is not LEASED', async () => {
    await clean();
    const leg = await newLeg(db.pool, a);
    await inTransaction(db.pool, { tenantId: a }, (tx) => enqueue(tx, { tenantId: a, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
    await rejects(db.pool.query(`update outbox set status = 'LEASED' where leg_id = $1`, [leg.id]), /check constraint/);
    await rejects(db.pool.query(`update outbox set lease_token = gen_random_uuid(), lease_owner = 'x', lease_expires_at = now() where leg_id = $1`, [leg.id]), /check constraint/);
    await rejects(db.pool.query(`update outbox set status = 'DONE' where leg_id = $1`, [leg.id]), /check constraint/);
  });

  describe('the worker’s cross-tenant claim (ADR-005 #4) and least privilege', () => {
    before(async () => {
      await clean();
      for (const t of [a, b]) {
        const leg = await newLeg(db.pool, t);
        await inTransaction(db.pool, { tenantId: t }, (tx) => enqueue(tx, { tenantId: t, legId: leg.id, kind: 'leg.submit', availableAt: T0 }));
      }
    });

    it('the worker, with no tenant declared, can see and lease outbox rows of every tenant', async () => {
      const seen = await attempt(db.pool, { role: 'worker', tenantId: null }, 'select tenant_id from outbox');
      assert.ok(!('error' in seen));
      assert.equal(new Set(seen.data.map((r) => r['tenant_id'])).size, 2);
      const leased = await attempt(db.pool, { role: 'worker', tenantId: null }, `update outbox set status = 'LEASED', lease_owner = 'w', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute', attempts = attempts + 1`);
      assert.ok(!('error' in leased) && leased.rows === 2);
    });

    it('but with no tenant declared it sees nothing else: no legs, no accounts, no journal lines, no balances', async () => {
      for (const table of ['legs', 'leg_status_log', 'accounts', 'account_balances', 'journal_entries', 'journal_lines', 'reservations']) {
        const r = await attempt(db.pool, { role: 'worker', tenantId: null }, `select count(*) n from ${table}`);
        assert.ok(!('error' in r) && r.data[0]!['n'] === '0', `worker saw rows of ${table} without declaring a tenant`);
      }
    });

    it('every other role sees only its own tenant’s outbox rows, and nothing without a declared tenant', async () => {
      for (const role of ['app_rw', 'readonly'] as const) {
        const none = await attempt(db.pool, { role, tenantId: null }, 'select count(*) n from outbox');
        assert.ok(!('error' in none) && none.data[0]!['n'] === '0', `${role} saw the outbox with no tenant`);
        const own = await attempt(db.pool, { role, tenantId: a }, 'select tenant_id from outbox');
        assert.ok(!('error' in own) && own.rows === 1 && own.data[0]!['tenant_id'] === a, `${role} should see exactly its own row`);
      }
    });

    it('the worker can touch lease bookkeeping only: not the tenant, the leg, the kind; and it cannot insert for a tenant it has not declared or delete', async () => {
      for (const set of ['tenant_id = gen_random_uuid()', `leg_id = gen_random_uuid()`, `kind = 'leg.lookup'`, 'created_at = now()']) {
        assertRefused(await attempt(db.pool, { role: 'worker', tenantId: null }, `update outbox set ${set}`), /permission denied/, `worker updating ${set}`);
      }
      assertRefused(await attempt(db.pool, { role: 'worker', tenantId: null }, 'delete from outbox'), /permission denied/, 'worker deleting outbox rows');
      const legOfB = (await db.pool.query<{ id: string }>('select id from legs where tenant_id = $1 limit 1', [b])).rows[0]!.id;
      const insertForB = `insert into outbox (tenant_id, leg_id, kind) values ($1, $2, 'leg.lookup')`;
      assertRefused(await attempt(db.pool, { role: 'worker', tenantId: null }, insertForB, [b, legOfB]), /row-level security/, 'worker inserting with no tenant declared');
      assertRefused(await attempt(db.pool, { role: 'worker', tenantId: a }, insertForB, [b, legOfB]), /row-level security/, 'worker inserting for a tenant it did not declare');
      const ok = await attempt(db.pool, { role: 'worker', tenantId: b }, insertForB, [b, legOfB]);
      assert.ok(!('error' in ok), 'the worker could not enqueue follow-up work inside a tenant transaction');
    });

    it('app_rw can enqueue for its own tenant only, and can neither lease, update nor delete rows; readonly can do none of it', async () => {
      const legOfA = (await db.pool.query<{ id: string }>('select id from legs where tenant_id = $1 limit 1', [a])).rows[0]!.id;
      const legOfB = (await db.pool.query<{ id: string }>('select id from legs where tenant_id = $1 limit 1', [b])).rows[0]!.id;
      const insert = `insert into outbox (tenant_id, leg_id, kind) values ($1, $2, 'leg.lookup')`;
      assert.ok(!('error' in (await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [a, legOfA]))));
      assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [b, legOfB]), /row-level security/, 'app_rw enqueueing for another tenant');
      assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, `update outbox set status = 'DONE'`), /permission denied/, 'app_rw updating outbox');
      assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, 'delete from outbox'), /permission denied/, 'app_rw deleting outbox');
      assertRefused(await attempt(db.pool, { role: 'readonly', tenantId: a }, insert, [a, legOfA]), /permission denied/, 'readonly enqueueing');
    });
  });
});
