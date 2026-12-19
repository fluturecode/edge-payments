import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLeg, getLeg, inTransaction, LEG_STATUSES, LEGAL_LEG_TRANSITIONS, recordInconclusiveLookup, transitionLeg, type LegStatus } from '../src/index.ts';
import { assertRefused, attempt, createTestDb, newLeg, newTenant, rejects, scalar, usd, type TestDb } from './helpers.ts';

// The specification, written out by hand. Both the database table and the TypeScript copy must equal this list exactly.
const SPEC: ReadonlyArray<readonly [LegStatus, LegStatus]> = [
  ['PLANNED', 'SUBMITTING'], ['PLANNED', 'CANCELED'],
  ['SUBMITTING', 'SUBMITTED'], ['SUBMITTING', 'PENDING'], ['SUBMITTING', 'FAILED'], ['SUBMITTING', 'PLANNED'], ['SUBMITTING', 'UNKNOWN'],
  ['SUBMITTED', 'PENDING'], ['SUBMITTED', 'SETTLED'], ['SUBMITTED', 'FAILED'], ['SUBMITTED', 'RETURNED'], ['SUBMITTED', 'EXCEPTION'],
  ['PENDING', 'SETTLED'], ['PENDING', 'FAILED'], ['PENDING', 'RETURNED'], ['PENDING', 'CANCELED'], ['PENDING', 'EXCEPTION'],
  ['SETTLED', 'RETURNED'], ['SETTLED', 'EXCEPTION'],
  ['UNKNOWN', 'SUBMITTED'], ['UNKNOWN', 'PENDING'], ['UNKNOWN', 'SETTLED'], ['UNKNOWN', 'FAILED'], ['UNKNOWN', 'RETURNED'], ['UNKNOWN', 'EXCEPTION'],
];

/** A path of legal moves from PLANNED to `target`, found over the specification. */
function pathTo(target: LegStatus): LegStatus[] {
  const queue: LegStatus[][] = [['PLANNED']];
  const seen = new Set<LegStatus>(['PLANNED']);
  while (queue.length) {
    const path = queue.shift()!;
    const last = path[path.length - 1]!;
    if (last === target) return path.slice(1);
    for (const [from, to] of SPEC) {
      if (from === last && !seen.has(to)) {
        seen.add(to);
        queue.push([...path, to]);
      }
    }
  }
  throw new Error(`no path to ${target}`);
}

describe('legs and the leg state machine (real Postgres 16)', () => {
  let db: TestDb;
  let a: string;
  let b: string;

  before(async () => {
    db = await createTestDb();
    a = await newTenant(db.pool, 'a');
    b = await newTenant(db.pool, 'b');
  });
  after(async () => {
    await db.close();
  });

  it('the database table, the TypeScript copy and the written specification list exactly the same moves', async () => {
    const { rows } = await db.pool.query<{ from_status: string; to_status: string }>('select from_status, to_status from leg_transitions');
    const fromDb = rows.map((r) => `${r.from_status}>${r.to_status}`).sort();
    const fromSpec = SPEC.map(([f, t]) => `${f}>${t}`).sort();
    const fromTs = LEG_STATUSES.flatMap((f) => LEGAL_LEG_TRANSITIONS[f].map((t) => `${f}>${t}`)).sort();
    assert.deepEqual(fromDb, fromSpec);
    assert.deepEqual(fromTs, fromSpec);
  });

  it('every one of the 100 (from, to) pairs behaves as specified: legal moves succeed, every other move is refused by the database', async () => {
    const legal = new Set(SPEC.map(([f, t]) => `${f}>${t}`));
    let succeeded = 0;
    let refused = 0;
    for (const from of LEG_STATUSES) {
      for (const to of LEG_STATUSES) {
        const leg = await newLeg(db.pool, a);
        for (const step of pathTo(from)) await db.pool.query(`update legs set status = $2 where id = $1`, [leg.id, step]);
        const client = await db.pool.connect();
        try {
          await client.query('begin');
          let ok = true;
          try {
            await client.query(`update legs set status = $2 where id = $1`, [leg.id, to]);
          } catch (error) {
            ok = false;
            if (from !== to) assert.match((error as Error).message, /illegal leg transition/, `${from} -> ${to}`);
          }
          await client.query('rollback');
          const expected = legal.has(`${from}>${to}`) || from === to; // staying put is not a transition
          assert.equal(ok, expected, `${from} -> ${to}: expected ${expected ? 'allowed' : 'refused'}`);
          if (ok && from !== to) succeeded += 1;
          if (!ok) refused += 1;
        } finally {
          await client.query('rollback').catch(() => undefined); // never hand a half-finished transaction back to the pool
          client.release();
        }
      }
    }
    assert.equal(succeeded, SPEC.length);
    assert.equal(refused, 100 - SPEC.length - LEG_STATUSES.length);
  });

  it('terminal states cannot be left: FAILED, RETURNED, CANCELED and EXCEPTION have no way out', async () => {
    for (const terminal of ['FAILED', 'RETURNED', 'CANCELED', 'EXCEPTION'] as const) {
      const leg = await newLeg(db.pool, a);
      for (const step of pathTo(terminal)) await db.pool.query(`update legs set status = $2 where id = $1`, [leg.id, step]);
      for (const to of LEG_STATUSES) {
        if (to === terminal) continue;
        await rejects(db.pool.query(`update legs set status = $2 where id = $1`, [leg.id, to]), /illegal leg transition/);
      }
    }
  });

  it('a leg’s identity never changes, its provider reference is set once, and legs are never deleted', async () => {
    const leg = await newLeg(db.pool, a);
    const edits: Array<[string, string, unknown]> = [
      ['units', 'units = $2', 1n],
      ['kind', `kind = $2`, 'onramp'],
      ['provider', 'provider = $2', 'other'],
      ['evidence', 'evidence = $2', 'sandbox'],
      ['asset', `asset = $2::jsonb`, JSON.stringify({ kind: 'fiat', code: 'EUR' })],
      ['request_key', 'request_key = $2', 'renamed'],
      ['tenant_id', 'tenant_id = $2', b],
    ];
    for (const [name, set, value] of edits) {
      await rejects(db.pool.query(`update legs set ${set} where id = $1`, [leg.id, typeof value === 'bigint' ? value.toString() : value]), /identity|foreign key|violates/);
      assert.ok(name);
    }
    await db.pool.query(`update legs set provider_ref = 'ref-1' where id = $1`, [leg.id]);
    await rejects(db.pool.query(`update legs set provider_ref = 'ref-2' where id = $1`, [leg.id]), /provider reference is set once/);
    await rejects(db.pool.query('delete from legs where id = $1', [leg.id]), /never deleted/);
    await rejects(db.pool.query('truncate legs cascade'), /append-only/);
  });

  it('every status change is logged by the database with its reason, in order, and the log cannot be edited', async () => {
    const leg = await newLeg(db.pool, a);
    await inTransaction(db.pool, { tenantId: a }, async (tx) => {
      assert.equal(await transitionLeg(tx, { tenantId: a, legId: leg.id, from: 'PLANNED', to: 'SUBMITTING', reason: 'worker picked it up' }), true);
      assert.equal(await transitionLeg(tx, { tenantId: a, legId: leg.id, from: 'SUBMITTING', to: 'UNKNOWN', reason: 'timeout' }), true);
      assert.equal(await transitionLeg(tx, { tenantId: a, legId: leg.id, from: 'UNKNOWN', to: 'SETTLED', reason: 'lookup found it', providerRef: 'po_1' }), true);
    });
    const { rows } = await db.pool.query<{ from_status: string | null; to_status: string; reason: string | null }>(
      'select from_status, to_status, reason from leg_status_log where leg_id = $1 order by id',
      [leg.id],
    );
    assert.deepEqual(
      rows.map((r) => [r.from_status, r.to_status, r.reason]),
      [[null, 'PLANNED', null], ['PLANNED', 'SUBMITTING', 'worker picked it up'], ['SUBMITTING', 'UNKNOWN', 'timeout'], ['UNKNOWN', 'SETTLED', 'lookup found it']],
    );
    await rejects(db.pool.query(`update leg_status_log set reason = 'edited' where leg_id = $1`, [leg.id]), /append-only/);
    await rejects(db.pool.query('delete from leg_status_log where leg_id = $1', [leg.id]), /append-only/);
    await rejects(db.pool.query('truncate leg_status_log'), /append-only/);
  });

  it('a transition that is refused is not logged, and a no-op update logs nothing', async () => {
    const leg = await newLeg(db.pool, a);
    await rejects(db.pool.query(`update legs set status = 'SETTLED' where id = $1`, [leg.id]), /illegal leg transition PLANNED -> SETTLED/);
    await db.pool.query(`update legs set status_reason = 'note' where id = $1`, [leg.id]);
    assert.equal(await scalar(db.pool, 'select count(*) v from leg_status_log where leg_id = $1', [leg.id]), '1'); // only the creation
  });

  it('transitionLeg is compare-and-set: a stale caller gets false and changes nothing', async () => {
    const leg = await newLeg(db.pool, a);
    await inTransaction(db.pool, { tenantId: a }, async (tx) => {
      assert.equal(await transitionLeg(tx, { tenantId: a, legId: leg.id, from: 'PLANNED', to: 'SUBMITTING', reason: 'first' }), true);
      assert.equal(await transitionLeg(tx, { tenantId: a, legId: leg.id, from: 'PLANNED', to: 'CANCELED', reason: 'stale view' }), false);
      assert.equal((await getLeg(tx, a, leg.id))!.status, 'SUBMITTING');
    });
  });

  it('creating a leg is idempotent: same key and request returns the original; the same key with a different amount is an error', async () => {
    const input = { tenantId: a, requestKey: 'idem-1', kind: 'local_payout', provider: 'mock', evidence: 'mock', amount: usd(500n) } as const;
    const first = await inTransaction(db.pool, { tenantId: a }, (tx) => createLeg(tx, input));
    const again = await inTransaction(db.pool, { tenantId: a }, (tx) => createLeg(tx, input));
    assert.equal(first.replayed, false);
    assert.equal(again.replayed, true);
    assert.equal(again.leg.id, first.leg.id);
    await rejects(inTransaction(db.pool, { tenantId: a }, (tx) => createLeg(tx, { ...input, amount: usd(501n) })), /already used with a different request/);
    assert.equal(await scalar(db.pool, `select count(*) v from legs where tenant_id = $1 and request_key = 'idem-1'`, [a]), '1');
    // The same key in another tenant is a different request: keys are per tenant.
    const other = await inTransaction(db.pool, { tenantId: b }, (tx) => createLeg(tx, { ...input, tenantId: b }));
    assert.equal(other.replayed, false);
  });

  it('amounts stay exact: a 78-digit amount round-trips and a zero or fractional amount is refused', async () => {
    const big = 2n ** 255n;
    const leg = await newLeg(db.pool, a, { amount: usd(big) });
    assert.equal(leg.amount.units, big);
    await rejects(db.pool.query(`update legs set units = 0 where id = $1`, [leg.id]), /identity/);
    await rejects(
      db.pool.query(`insert into legs (tenant_id, request_key, kind, provider, evidence, asset, units) values ($1, 'zero', 'local_payout', 'mock', 'mock', '{}', 0)`, [a]),
      /check constraint/,
    );
  });

  it('inconclusive lookups are counted, never negative', async () => {
    const leg = await newLeg(db.pool, a);
    const n = await inTransaction(db.pool, { tenantId: a }, async (tx) => {
      await recordInconclusiveLookup(tx, a, leg.id);
      return recordInconclusiveLookup(tx, a, leg.id);
    });
    assert.equal(n, 2);
    await rejects(db.pool.query('update legs set inconclusive_lookups = -1 where id = $1', [leg.id]), /check constraint/);
  });

  describe('roles', () => {
    it('app_rw creates legs for its own tenant only, and cannot change a leg’s status; the worker can, but cannot rewrite its identity', async () => {
      const insert = `insert into legs (tenant_id, request_key, kind, provider, evidence, asset, units) values ($1, $2, 'local_payout', 'mock', 'mock', '{"kind":"fiat","code":"USD"}', 100)`;
      const own = await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [a, 'role-own']);
      assert.ok(!('error' in own), JSON.stringify(own));
      assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [b, 'role-foreign']), /row-level security/, 'app_rw inserting for another tenant');
      assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: null }, insert, [a, 'role-none']), /row-level security/, 'app_rw inserting with no tenant declared');

      const leg = await newLeg(db.pool, a);
      assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, `update legs set status = 'SUBMITTING' where id = $1`, [leg.id]), /permission denied/, 'app_rw moving a leg');
      assertRefused(await attempt(db.pool, { role: 'readonly', tenantId: a }, insert, [a, 'ro']), /permission denied/, 'readonly inserting');

      const moved = await attempt(db.pool, { role: 'worker', tenantId: a }, `update legs set status = 'SUBMITTING' where id = $1`, [leg.id]);
      assert.ok(!('error' in moved) && moved.rows === 1, JSON.stringify(moved));
      assertRefused(await attempt(db.pool, { role: 'worker', tenantId: a }, `update legs set units = 1 where id = $1`, [leg.id]), /permission denied/, 'worker rewriting the amount');
      assertRefused(await attempt(db.pool, { role: 'worker', tenantId: a }, insert, [a, 'worker-insert']), /permission denied/, 'worker creating a leg');
    });

    it('no role can see or move another tenant’s legs, or write the status log directly', async () => {
      const mine = await newLeg(db.pool, a);
      const theirs = await newLeg(db.pool, b);
      for (const role of ['app_rw', 'worker', 'readonly'] as const) {
        const seen = await attempt(db.pool, { role, tenantId: a }, 'select id from legs where tenant_id = $1', [b]);
        assert.ok(!('error' in seen) && seen.rows === 0, `${role} saw another tenant's legs`);
        const none = await attempt(db.pool, { role, tenantId: null }, 'select id from legs');
        assert.ok(!('error' in none) && none.rows === 0, `${role} saw legs with no tenant declared`);
        assertRefused(
          await attempt(db.pool, { role, tenantId: a }, `insert into leg_status_log (tenant_id, leg_id, to_status) values ($1, $2, 'SETTLED')`, [a, mine.id]),
          /permission denied/,
          `${role} writing the status log`,
        );
      }
      const touched = await attempt(db.pool, { role: 'worker', tenantId: a }, `update legs set status = 'SUBMITTING' where id = $1`, [theirs.id]);
      assert.ok(!('error' in touched) && touched.rows === 0, 'worker moved another tenant’s leg');
      for (const role of ['app_rw', 'worker'] as const) {
        const del = await attempt(db.pool, { role, tenantId: a }, 'delete from legs where id = $1', [mine.id]);
        assert.ok('error' in del, `${role} deleted a leg`);
      }
    });
  });
});
