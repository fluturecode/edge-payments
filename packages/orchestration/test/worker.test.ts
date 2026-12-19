import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  backoffMs,
  claim,
  enqueue,
  inTransaction,
  ManualClock,
  processInbox,
  processOutbox,
  receive,
  recordInconclusiveLookup,
  transitionLeg,
  type Disposition,
  type WorkerOptions,
} from '../src/index.ts';
import { createTestDb, newLeg, newTenant, scalar, type TestDb } from './helpers.ts';

// Every worker below runs as the restricted `worker` role, not as the administrator: if the grants were too narrow, these tests would fail.
describe('worker: claim, process in a tenant transaction, finish (real Postgres 16)', () => {
  let db: TestDb;
  let a: string;
  let b: string;
  let clock: ManualClock;

  before(async () => {
    db = await createTestDb();
    a = await newTenant(db.pool, 'a');
    b = await newTenant(db.pool, 'b');
  });
  after(async () => {
    await db.close();
  });
  beforeEach(async () => {
    clock = new ManualClock();
    await db.pool.query('delete from outbox');
  });

  const worker = (id: string, extra: Partial<WorkerOptions> = {}): WorkerOptions => ({ pool: db.pool, clock, workerId: id, role: 'worker', leaseMs: 30_000, ...extra });
  const queue = async (tenantId: string) => {
    const leg = await newLeg(db.pool, tenantId);
    await inTransaction(db.pool, { tenantId }, (tx) => enqueue(tx, { tenantId, legId: leg.id, kind: 'leg.submit', availableAt: clock.now() }));
    return leg;
  };
  const outboxRow = async (legId: string) => (await db.pool.query<{ status: string; attempts: number; available_at: Date; note: string | null }>('select status, attempts, available_at, note from outbox where leg_id = $1', [legId])).rows[0]!;

  it('processes rows from several tenants, each inside a transaction scoped to that tenant, and finishes them', async () => {
    const [la, lb] = [await queue(a), await queue(b)];
    const seen: Array<{ tenant: string; visibleLegs: string; otherTenantLegs: string }> = [];
    const result = await processOutbox(worker('w1'), async (tx, item) => {
      const visible = await tx.query<{ n: string }>('select count(*) n from legs');
      const other = await tx.query<{ n: string }>('select count(*) n from legs where tenant_id <> $1', [item.tenantId]);
      seen.push({ tenant: item.tenantId, visibleLegs: visible.rows[0]!.n, otherTenantLegs: other.rows[0]!.n });
      // The worker role may move a leg inside its tenant transaction.
      assert.equal(await transitionLeg(tx, { tenantId: item.tenantId, legId: item.legId, from: 'PLANNED', to: 'SUBMITTING', reason: 'claimed by worker' }), true);
      return { kind: 'done' };
    });
    assert.deepEqual({ claimed: result.claimed, done: result.done, failed: result.failed }, { claimed: 2, done: 2, failed: 0 });
    for (const s of seen) assert.equal(s.otherTenantLegs, '0', 'a handler could see another tenant’s legs');
    assert.equal((await outboxRow(la.id)).status, 'DONE');
    assert.equal((await outboxRow(lb.id)).status, 'DONE');
    assert.equal(await scalar(db.pool, `select status v from legs where id = $1`, [la.id]), 'SUBMITTING');
  });

  it('a handler that throws leaves no trace: its changes roll back and the row goes back with a growing delay', async () => {
    const leg = await queue(a);
    const handler = async (tx: import('@edge-payments/ledger').Tx): Promise<Disposition> => {
      await recordInconclusiveLookup(tx, a, leg.id); // a write the worker role is allowed to make
      throw new Error('provider exploded');
    };
    const r1 = await processOutbox(worker('w1'), (tx) => handler(tx));
    assert.equal(r1.failed, 1);
    assert.equal(await scalar(db.pool, `select inconclusive_lookups v from legs where id = $1`, [leg.id]), '0', 'the handler’s write survived its own failure');
    let row = await outboxRow(leg.id);
    assert.equal(row.status, 'READY');
    assert.equal(row.attempts, 1);
    assert.match(row.note ?? '', /provider exploded/);
    assert.equal(row.available_at.getTime(), clock.now().getTime() + backoffMs(1));

    // Not claimable until the delay passes, then the delay doubles.
    assert.equal((await processOutbox(worker('w1'), (tx) => handler(tx))).claimed, 0);
    clock.advance(backoffMs(1));
    assert.equal((await processOutbox(worker('w1'), (tx) => handler(tx))).failed, 1);
    row = await outboxRow(leg.id);
    assert.equal(row.attempts, 2);
    assert.equal(row.available_at.getTime(), clock.now().getTime() + backoffMs(2));
    assert.equal(backoffMs(2), 2 * backoffMs(1));
  });

  it('a row that keeps failing is given up after maxAttempts and the dead-row hook runs in the same transaction', async () => {
    const leg = await queue(a);
    const deadNotes: string[] = [];
    const opts = worker('w1', { maxAttempts: 3 });
    for (let i = 0; i < 5; i += 1) {
      await processOutbox(
        opts,
        async () => {
          throw new Error('always fails');
        },
        {
          onDead: async (tx, item, note) => {
            deadNotes.push(note);
            await tx.query(`select 1 from legs where id = $1`, [item.legId]); // runs inside the tenant transaction
          },
        },
      );
      clock.advance(120_000);
    }
    const row = await outboxRow(leg.id);
    assert.equal(row.status, 'DEAD');
    assert.equal(row.attempts, 3);
    assert.equal(deadNotes.length, 1);
    assert.match(deadNotes[0]!, /always fails/);
  });

  it('a poison row that crashes every worker is given up without calling the handler again', async () => {
    const leg = await queue(a);
    // Simulate three workers that each claim the row and die (never finish): only the lease expiring frees it.
    for (let i = 0; i < 3; i += 1) {
      const got = await inTransaction(db.pool, { role: 'worker' }, (tx) => claim(tx, 'outbox', { owner: `crashy-${i}`, limit: 1, leaseMs: 30_000, now: clock.now() }));
      assert.equal(got.length, 1);
      clock.advance(31_000);
    }
    let called = 0;
    const dead: string[] = [];
    const r = await processOutbox(worker('w9', { maxAttempts: 3 }), async () => { called += 1; return { kind: 'done' }; }, { onDead: async (_tx, _i, note) => { dead.push(note); } });
    assert.equal(called, 0, 'the handler was called for a row that had already exhausted its attempts');
    assert.equal(r.dead, 1);
    assert.equal((await outboxRow(leg.id)).status, 'DEAD');
    assert.match(dead[0]!, /gave up after 3 attempts/);
  });

  it('a worker that is too slow loses its lease: the other worker’s result stands and the slow one’s changes are rolled back', async () => {
    const leg = await queue(a);
    let slowTouched = false;
    let fastTouched = false;
    const slow = await processOutbox(worker('slow'), async (tx, item) => {
      // While "slow" is working, its lease runs out and a second worker takes over the same row and finishes it.
      clock.advance(31_000);
      const fast = await processOutbox(worker('fast'), async (tx2, item2) => {
        fastTouched = true;
        await transitionLeg(tx2, { tenantId: item2.tenantId, legId: item2.legId, from: 'PLANNED', to: 'SUBMITTING', reason: 'fast worker' });
        return { kind: 'done' };
      });
      assert.equal(fast.done, 1);
      slowTouched = true;
      await recordInconclusiveLookup(tx, item.tenantId, item.legId);
      return { kind: 'done' };
    });
    assert.equal(slow.leaseLost, 1);
    assert.equal(slow.done, 0);
    assert.ok(slowTouched && fastTouched);
    assert.equal(await scalar(db.pool, `select inconclusive_lookups v from legs where id = $1`, [leg.id]), '0', 'the slow worker’s write survived losing its lease');
    assert.equal(await scalar(db.pool, `select reason v from leg_status_log where leg_id = $1 and to_status = 'SUBMITTING'`, [leg.id]), 'fast worker');
    assert.equal((await outboxRow(leg.id)).status, 'DONE');
  });

  it('a handler can ask for a retry later (for example: the event arrived before the leg it refers to)', async () => {
    const leg = await queue(a);
    const r = await processOutbox(worker('w1'), async () => ({ kind: 'retry', delayMs: 7_000, note: 'not ready yet' }));
    assert.equal(r.retried, 1);
    const row = await outboxRow(leg.id);
    assert.equal(row.status, 'READY');
    assert.equal(row.available_at.getTime(), clock.now().getTime() + 7_000);
    assert.equal(row.note, 'not ready yet');
  });

  it('inbox events go through the same worker: each is processed once, in a tenant transaction', async () => {
    for (const [tenant, id] of [[a, 'ev-1'], [b, 'ev-2']] as const) {
      await inTransaction(db.pool, { tenantId: tenant }, (tx) => receive(tx, { tenantId: tenant, provider: 'mock', eventId: id, payload: { id }, receivedAt: clock.now() }));
    }
    const handled: string[] = [];
    const r = await processInbox(worker('w1'), async (_tx, item) => {
      handled.push(item.eventId);
      return { kind: 'done', note: 'applied' };
    });
    assert.equal(r.done >= 2, true);
    assert.ok(handled.includes('ev-1') && handled.includes('ev-2'));
    const again = await processInbox(worker('w1'), async () => ({ kind: 'done' }));
    assert.equal(again.claimed, 0, 'a processed event was claimed again');
  });
});

describe('backoff', () => {
  it('doubles up to a cap and rejects nonsense', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffMs(n)), [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    assert.equal(backoffMs(1_000), 60_000);
    assert.throws(() => backoffMs(0), /positive integer/);
    assert.throws(() => backoffMs(1.5), /positive integer/);
  });
});
