import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { claim, claimInbox, complete, inTransaction, ManualClock, receive } from '../src/index.ts';
import { assertRefused, attempt, createTestDb, newTenant, rejects, scalar, type TestDb } from './helpers.ts';

describe('inbox: verified events, deduplicated (real Postgres 16)', () => {
  const clock = new ManualClock();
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

  const event = (tenantId: string, eventId: string, extra: Record<string, unknown> = {}) => ({
    tenantId,
    provider: 'mock',
    eventId,
    payload: { type: 'payout.settled', ...extra },
    receivedAt: clock.now(),
  });

  it('the same event delivered twice is stored once, so it can only cause one state change', async () => {
    const first = await inTransaction(db.pool, { tenantId: a }, (tx) => receive(tx, event(a, 'evt_1')));
    const second = await inTransaction(db.pool, { tenantId: a }, (tx) => receive(tx, event(a, 'evt_1')));
    const third = await inTransaction(db.pool, { tenantId: a }, (tx) => receive(tx, event(a, 'evt_1', { amount: '999' })));
    assert.deepEqual([first, second, third], [true, false, false]);
    assert.equal(await scalar(db.pool, `select count(*) v from inbox where tenant_id = $1 and event_id = 'evt_1'`, [a]), '1');
    // The first delivery's payload is what is kept: a later, different payload under the same event id does not overwrite the evidence.
    assert.equal(await scalar(db.pool, `select payload->>'amount' v from inbox where tenant_id = $1 and event_id = 'evt_1'`, [a]), 'null');
  });

  it('the dedupe key is (tenant, provider, account, event id): any other combination is a different event', async () => {
    await inTransaction(db.pool, { tenantId: a }, async (tx) => {
      assert.equal(await receive(tx, { ...event(a, 'evt_k'), providerAccount: 'acct_1' }), true);
      assert.equal(await receive(tx, { ...event(a, 'evt_k'), providerAccount: 'acct_2' }), true);
      assert.equal(await receive(tx, { ...event(a, 'evt_k'), provider: 'other' }), true);
    });
    // Another tenant receiving the same provider event id is not a duplicate of ours, and learns nothing about ours.
    assert.equal(await inTransaction(db.pool, { tenantId: b }, (tx) => receive(tx, event(b, 'evt_k'))), true);
  });

  it('a stored event is evidence and never changes; the worker may only lease it, never rewrite it', async () => {
    await inTransaction(db.pool, { tenantId: a }, (tx) => receive(tx, event(a, 'evt_immutable')));
    await rejects(db.pool.query(`update inbox set payload = '{"forged":true}' where event_id = 'evt_immutable'`), /immutable/);
    await rejects(db.pool.query(`update inbox set event_id = 'other' where event_id = 'evt_immutable'`), /immutable/);
    await rejects(db.pool.query(`delete from inbox where event_id = 'evt_immutable'`), /never deleted/);
    assertRefused(await attempt(db.pool, { role: 'worker', tenantId: null }, `update inbox set payload = '{}'`), /permission denied/, 'worker rewriting a payload');
    assertRefused(await attempt(db.pool, { role: 'worker', tenantId: null }, `delete from inbox`), /permission denied/, 'worker deleting events');
    assertRefused(await attempt(db.pool, { role: 'worker', tenantId: a }, `insert into inbox (tenant_id, provider, event_id, payload) values ($1, 'mock', 'x', '{}')`, [a]), /permission denied/, 'worker receiving events');
  });

  it('roles: app_rw receives for its own tenant only and cannot lease; the worker leases across tenants and sees nothing else', async () => {
    const insert = `insert into inbox (tenant_id, provider, event_id, payload) values ($1, 'mock', $2, '{}')`;
    assert.ok(!('error' in (await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [a, 'role-ok']))));
    assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, insert, [b, 'role-bad']), /row-level security/, 'app_rw receiving for another tenant');
    assertRefused(await attempt(db.pool, { role: 'app_rw', tenantId: a }, `update inbox set status = 'DONE'`), /permission denied/, 'app_rw leasing');
    assertRefused(await attempt(db.pool, { role: 'readonly', tenantId: a }, insert, [a, 'ro']), /permission denied/, 'readonly receiving');

    const mine = await attempt(db.pool, { role: 'app_rw', tenantId: a }, 'select distinct tenant_id from inbox');
    assert.ok(!('error' in mine) && mine.rows === 1 && mine.data[0]!['tenant_id'] === a);
    const none = await attempt(db.pool, { role: 'app_rw', tenantId: null }, 'select count(*) n from inbox');
    assert.ok(!('error' in none) && none.data[0]!['n'] === '0');
    const everyone = await attempt(db.pool, { role: 'worker', tenantId: null }, 'select distinct tenant_id from inbox');
    assert.ok(!('error' in everyone) && everyone.rows === 2);
  });

  it('events are claimed oldest first with a lease, finished with the token, and a stale token cannot finish them', async () => {
    const c = new ManualClock();
    // Earlier tests left unprocessed events behind, and they are older than the ones below. Process them first so this test sees only its own.
    for (const left of await inTransaction(db.pool, {}, (tx) => claimInbox(tx, { owner: 'drain', limit: 500, leaseMs: 1_000, now: c.now() }))) {
      await inTransaction(db.pool, {}, (tx) => complete(tx, 'inbox', left.id, left.leaseToken, c.now()));
    }
    const other = await newTenant(db.pool, 'c');
    for (const [i, id] of ['e1', 'e2', 'e3'].entries()) {
      await inTransaction(db.pool, { tenantId: other }, (tx) => receive(tx, { tenantId: other, provider: 'mock', eventId: `order-${id}`, payload: { i }, receivedAt: new Date(c.now().getTime() + i) }));
    }
    c.advance(1_000);
    const claimed = await inTransaction(db.pool, {}, (tx) => claimInbox(tx, { owner: 'w1', limit: 50, leaseMs: 30_000, now: c.now() }));
    const mine = claimed.filter((i) => i.tenantId === other);
    assert.deepEqual(mine.map((i) => i.eventId), ['order-e1', 'order-e2', 'order-e3']);
    assert.deepEqual(mine.map((i) => (i.payload as { i: number }).i), [0, 1, 2]);

    const first = mine[0]!;
    c.advance(31_000);
    const [retaken] = await inTransaction(db.pool, {}, (tx) => claim(tx, 'inbox', { owner: 'w2', limit: 1, leaseMs: 30_000, now: c.now() }));
    assert.ok(retaken);
    assert.equal(retaken.id, first.id, 'the oldest expired lease should be retaken first');
    const stale = await inTransaction(db.pool, {}, (tx) => complete(tx, 'inbox', first.id, first.leaseToken, c.now()));
    const fresh = await inTransaction(db.pool, {}, (tx) => complete(tx, 'inbox', retaken.id, retaken.leaseToken, c.now()));
    assert.equal(stale, false, 'a worker with an expired, taken-over lease finished the event');
    assert.equal(fresh, true);
  });
});
