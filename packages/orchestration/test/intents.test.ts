import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createIntent, deriveIntentStatus, inTransaction, INTENT_STATUSES, LEGAL_INTENT_TRANSITIONS, type IntentStatus, type LegStatus } from '../src/index.ts';
import { assertRefused, attempt, createTestDb, newTenant, rejects, scalar, usd, type TestDb } from './helpers.ts';

// The specification, written out by hand. The database table and the TypeScript copy must both equal it exactly.
const SPEC: ReadonlyArray<readonly [IntentStatus, IntentStatus]> = [
  ['CREATED', 'RESERVED'], ['CREATED', 'EXECUTING'], ['CREATED', 'FAILED'], ['CREATED', 'CANCELED'], ['CREATED', 'EXCEPTION'],
  ['RESERVED', 'EXECUTING'], ['RESERVED', 'FAILED'], ['RESERVED', 'CANCELED'], ['RESERVED', 'EXCEPTION'],
  ['EXECUTING', 'SETTLED'], ['EXECUTING', 'FAILED'], ['EXECUTING', 'RETURNED'], ['EXECUTING', 'CANCELED'], ['EXECUTING', 'EXCEPTION'],
  ['SETTLED', 'RETURNED'], ['SETTLED', 'EXCEPTION'],
];

function pathTo(target: IntentStatus): IntentStatus[] {
  const queue: IntentStatus[][] = [['CREATED']];
  const seen = new Set<IntentStatus>(['CREATED']);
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

describe('deriveIntentStatus: an intent is only ever what its legs say', () => {
  const cases: Array<[string, LegStatus[], boolean, IntentStatus]> = [
    ['no legs, no hold', [], false, 'CREATED'],
    ['no legs, funds held', [], true, 'RESERVED'],
    ['a planned leg has confirmed nothing', ['PLANNED'], true, 'RESERVED'],
    ['a leg mid-submit has confirmed nothing', ['SUBMITTING'], true, 'RESERVED'],
    ['accepted by the provider', ['SUBMITTED'], true, 'EXECUTING'],
    ['pending at the provider', ['PENDING'], false, 'EXECUTING'],
    ['an unresolved outcome is still executing, never failed', ['UNKNOWN'], true, 'EXECUTING'],
    ['settled', ['SETTLED'], true, 'SETTLED'],
    ['failed', ['FAILED'], true, 'FAILED'],
    ['canceled', ['CANCELED'], true, 'CANCELED'],
    ['failed and canceled legs together are a failure', ['FAILED', 'CANCELED'], true, 'FAILED'],
    ['returned', ['RETURNED'], true, 'RETURNED'],
    ['settled then returned', ['SETTLED', 'RETURNED'], true, 'RETURNED'],
    ['a leg in exception makes the intent exception, whatever else is true', ['SETTLED', 'EXCEPTION'], true, 'EXCEPTION'],
    ['settled beside a failed leg is a partial outcome: a human decides', ['SETTLED', 'FAILED'], true, 'EXCEPTION'],
    ['returned beside a canceled leg is a partial outcome: a human decides', ['RETURNED', 'CANCELED'], true, 'EXCEPTION'],
    ['one leg done, another still in flight', ['SETTLED', 'SUBMITTED'], true, 'EXECUTING'],
  ];
  for (const [name, legs, held, expected] of cases) {
    it(name, () => assert.equal(deriveIntentStatus(legs, held), expected));
  }
});

describe('intents and the intent state machine (real Postgres 16)', () => {
  let db: TestDb;
  let a: string;
  let b: string;
  let n = 0;

  before(async () => {
    db = await createTestDb();
    a = await newTenant(db.pool, 'a');
    b = await newTenant(db.pool, 'b');
  });
  after(async () => {
    await db.close();
  });

  const newTopUp = (tenantId: string, requestKey = `intent-${(n += 1)}`) =>
    inTransaction(db.pool, { tenantId }, (tx) =>
      createIntent(tx, { tenantId, requestKey, kind: 'card_top_up', wallet: 'w1', provider: 'mock', evidence: 'mock', amount: usd(10_000n) }),
    );

  it('the database table, the TypeScript copy and the written specification list exactly the same moves', async () => {
    const { rows } = await db.pool.query<{ from_status: string; to_status: string }>('select from_status, to_status from intent_transitions');
    const fromDb = rows.map((r) => `${r.from_status}>${r.to_status}`).sort();
    const fromSpec = SPEC.map(([f, t]) => `${f}>${t}`).sort();
    const fromTs = INTENT_STATUSES.flatMap((f) => LEGAL_INTENT_TRANSITIONS[f].map((t) => `${f}>${t}`)).sort();
    assert.deepEqual(fromDb, fromSpec);
    assert.deepEqual(fromTs, fromSpec);
  });

  it('every one of the 64 (from, to) pairs behaves as specified', async () => {
    const legal = new Set(SPEC.map(([f, t]) => `${f}>${t}`));
    for (const from of INTENT_STATUSES) {
      for (const to of INTENT_STATUSES) {
        const { intent } = await newTopUp(a);
        for (const step of pathTo(from)) await db.pool.query('update intents set status = $2 where id = $1', [intent.id, step]);
        const client = await db.pool.connect();
        let ok = true;
        try {
          await client.query('begin');
          try {
            await client.query('update intents set status = $2 where id = $1', [intent.id, to]);
          } catch (error) {
            ok = false;
            if (from !== to) assert.match((error as Error).message, /illegal intent transition/, `${from} -> ${to}`);
          }
        } finally {
          await client.query('rollback').catch(() => undefined);
          client.release();
        }
        const expected = legal.has(`${from}>${to}`) || from === to;
        assert.equal(ok, expected, `${from} -> ${to}: expected ${expected ? 'allowed' : 'refused'}`);
      }
    }
  });

  it('creating an intent is idempotent; the same key with a different request is an error', async () => {
    const first = await newTopUp(a, 'same-key');
    assert.equal(first.replayed, false);
    assert.equal(first.intent.status, 'CREATED');
    const second = await newTopUp(a, 'same-key');
    assert.equal(second.replayed, true);
    assert.equal(second.intent.id, first.intent.id);
    await rejects(
      inTransaction(db.pool, { tenantId: a }, (tx) =>
        createIntent(tx, { tenantId: a, requestKey: 'same-key', kind: 'card_top_up', wallet: 'w1', provider: 'mock', evidence: 'mock', amount: usd(10_001n) }),
      ),
      /already used with a different request/,
    );
    assert.equal((await newTopUp(b, 'same-key')).replayed, false, 'the key is scoped to the tenant');
  });

  it('a payout without a funds hold is refused by the database, and so is a top-up with a made-up one', async () => {
    await rejects(
      inTransaction(db.pool, { tenantId: a }, (tx) =>
        createIntent(tx, { tenantId: a, requestKey: 'no-hold', kind: 'payout', wallet: 'w1', provider: 'mock', evidence: 'mock', amount: usd(2_500n) }),
      ),
      /check constraint|violates/,
    );
    await rejects(
      inTransaction(db.pool, { tenantId: a }, (tx) =>
        createIntent(tx, {
          tenantId: a, requestKey: 'fake-hold', kind: 'card_top_up', wallet: 'w1', provider: 'mock', evidence: 'mock', amount: usd(2_500n),
          reservationId: '00000000-0000-0000-0000-000000000001',
        }),
      ),
      /violates/,
    );
  });

  it('an intent’s identity never changes and it is never deleted', async () => {
    const { intent } = await newTopUp(a);
    const edits: Array<[string, string, unknown]> = [
      ['units', 'units = $2', 1n], ['kind', 'kind = $2', 'payout'], ['wallet', 'wallet = $2', 'w2'], ['provider', 'provider = $2', 'other'],
      ['evidence', 'evidence = $2', 'sandbox'], ['request_key', 'request_key = $2', 'renamed'], ['tenant_id', 'tenant_id = $2', b],
    ];
    for (const [, set, value] of edits) {
      await rejects(db.pool.query(`update intents set ${set} where id = $1`, [intent.id, typeof value === 'bigint' ? value.toString(10) : value]), /identity|violates|never changes/);
    }
    await rejects(db.pool.query('delete from intents where id = $1', [intent.id]), /never deleted/);
  });

  it('every status change is logged, in order, and the log cannot be edited', async () => {
    const { intent } = await newTopUp(a);
    await db.pool.query(`update intents set status = 'EXECUTING', status_reason = 'accepted' where id = $1`, [intent.id]);
    await db.pool.query(`update intents set status = 'SETTLED', status_reason = 'provider settled' where id = $1`, [intent.id]);
    const { rows } = await db.pool.query<{ from_status: string | null; to_status: string }>('select from_status, to_status from intent_status_log where intent_id = $1 order by id', [intent.id]);
    assert.deepEqual(rows.map((r) => `${r.from_status ?? '-'}>${r.to_status}`), ['->CREATED', 'CREATED>EXECUTING', 'EXECUTING>SETTLED']);
    await rejects(db.pool.query('update intent_status_log set to_status = $2 where intent_id = $1', [intent.id, 'FAILED']), /append-only|not allowed|permission/i);
    await rejects(db.pool.query('delete from intent_status_log where intent_id = $1', [intent.id]), /append-only|not allowed|permission/i);
  });

  it('roles: the request path can create an intent but not move it; the worker can move its status but not create one; tenants are isolated', async () => {
    const { intent } = await newTopUp(a);
    const insert = `insert into intents (tenant_id, request_key, kind, wallet, provider, evidence, asset, units) values ($1, 'role-test', 'card_top_up', 'w1', 'mock', 'mock', '{"kind":"fiat","code":"USD"}'::jsonb, 5)`;
    assert.ok(!('error' in (await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [a]))), 'app_rw may create');
    assertRefused(await attempt(db.pool, { role: 'worker', tenantId: a }, insert, [a]), /permission denied/, 'worker may not create');
    assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, `update intents set status = 'EXECUTING' where id = $1`, [intent.id]), /permission denied/, 'app_rw may not move');
    const moved = await attempt(db.pool, { role: 'worker', tenantId: a }, `update intents set status = 'EXECUTING' where id = $1`, [intent.id]);
    assert.ok(!('error' in moved) && moved.rows === 1, 'worker may move its own tenant’s intent');
    assertRefused(await attempt(db.pool, { role: 'worker', tenantId: a }, `update intents set wallet = 'w9' where id = $1`, [intent.id]), /permission denied/, 'worker may not edit identity columns');
    const other = await attempt(db.pool, { role: 'worker', tenantId: b }, `update intents set status = 'EXECUTING' where id = $1`, [intent.id]);
    assert.ok(!('error' in other) && other.rows === 0, 'another tenant sees and changes nothing');
    const seen = await attempt(db.pool, { role: 'readonly', tenantId: b }, 'select id from intents where id = $1', [intent.id]);
    assert.ok(!('error' in seen) && seen.rows === 0);
    assert.equal(await scalar(db.pool, 'select count(*)::text v from intents where id = $1', [intent.id]), '1');
  });
});
