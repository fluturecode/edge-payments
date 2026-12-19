import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MAX_UNITS, makeAmount } from '@edge-payments/domain';
import {
  createAccount,
  getBalance,
  postEntry,
  reverseEntry,
  verifyBalances,
  withTenant,
} from '../src/index.ts';
import { MOCK_USDC, MOCK_WEI, USD, count, createTestDb, fund, rejects, seedTenant, transfer, usd, type TestDb } from './helpers.ts';

describe('ledger invariants (real Postgres 16)', () => {
  let db: TestDb;
  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await db.close();
  });

  it('posts the USD 100 card top-up from the accounting policy and stays balanced', async () => {
    const w = await seedTenant(db.pool);
    // Step 1: payment captured at the provider; we owe the customer 10000, held as pending.
    await transfer(db.pool, w.tenantId, 'topup-1', w.receivable, w.pending, 10000n);
    // Step 1b: the provider's fee (illustrative 320) becomes an expense and reduces what the provider owes us.
    await transfer(db.pool, w.tenantId, 'topup-1-fee', w.fees, w.receivable, 320n);
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.receivable), 9680n);
      assert.equal(await getBalance(tx, w.pending), 10000n);
      assert.equal(await getBalance(tx, w.fees), 320n);
      assert.deepEqual(await verifyBalances(tx, w.tenantId), []);
    });
  });

  it('rejects an unbalanced entry and writes nothing', async () => {
    const w = await seedTenant(db.pool);
    await rejects(
      withTenant(db.pool, w.tenantId, (tx) =>
        postEntry(tx, {
          tenantId: w.tenantId,
          idempotencyKey: 'unbalanced',
          reference: 'x',
          evidence: 'mock',
          lines: [
            { account: w.receivable, side: 'debit', amount: usd(10000n) },
            { account: w.pending, side: 'credit', amount: usd(9999n) },
          ],
        }),
      ),
      /unbalanced/,
    );
    assert.equal(await count(db.pool, `select count(*) n from journal_entries where tenant_id = $1`, [w.tenantId]), 0);
  });

  it('rejects a one-line entry', async () => {
    const w = await seedTenant(db.pool);
    await rejects(
      withTenant(db.pool, w.tenantId, (tx) =>
        postEntry(tx, {
          tenantId: w.tenantId,
          idempotencyKey: 'one-line',
          reference: 'x',
          evidence: 'mock',
          lines: [{ account: w.receivable, side: 'debit', amount: usd(100n) }],
        }),
      ),
      /at least two lines/,
    );
  });

  it('rejects an entry that balances only by number across different assets', async () => {
    const w = await seedTenant(db.pool);
    const usdc = await withTenant(db.pool, w.tenantId, (tx) =>
      createAccount(tx, { tenantId: w.tenantId, code: 'liabilities:wallet:available:cust1-usdc', asset: MOCK_USDC, kind: 'liability', nonNegative: true }),
    );
    // 100 cents of USD against 100 atomic units of USDC: equal numbers, different assets, so not balanced.
    await rejects(
      withTenant(db.pool, w.tenantId, (tx) =>
        postEntry(tx, {
          tenantId: w.tenantId,
          idempotencyKey: 'mixed',
          reference: 'x',
          evidence: 'mock',
          lines: [
            { account: w.receivable, side: 'debit', amount: usd(100n) },
            { account: usdc, side: 'credit', amount: makeAmount(MOCK_USDC, 100n) },
          ],
        }),
      ),
      /unbalanced for asset/,
    );
  });

  it('the deferred trigger is a backstop for raw inserts that bypass post_entry', async () => {
    const w = await seedTenant(db.pool);
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      // The commit-time check runs under row-level security (ADR-005), so even raw writes must declare their tenant.
      await client.query(`select set_config('app.tenant_id', $1, true)`, [w.tenantId]);
      const { rows } = await client.query<{ id: string }>(
        `insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence)
         values ($1, 'raw-unbalanced', 'h', 'raw', 'mock') returning id`,
        [w.tenantId],
      );
      const entry = rows[0]!.id;
      await client.query(
        `insert into journal_lines (entry_id, tenant_id, account_id, asset_key, side, units)
         select $1, $2, id, asset_key, 'debit', 100 from accounts where id = $3`,
        [entry, w.tenantId, w.receivable.id],
      );
      await client.query(
        `insert into journal_lines (entry_id, tenant_id, account_id, asset_key, side, units)
         select $1, $2, id, asset_key, 'credit', 99 from accounts where id = $3`,
        [entry, w.tenantId, w.pending.id],
      );
      await rejects(client.query('commit'), /unbalanced/);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }

    const empty = await db.pool.connect();
    try {
      await empty.query('begin');
      await empty.query(`select set_config('app.tenant_id', $1, true)`, [w.tenantId]);
      await empty.query(
        `insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence)
         values ($1, 'raw-empty', 'h', 'raw', 'mock')`,
        [w.tenantId],
      );
      await rejects(empty.query('commit'), /at least two are required/);
    } finally {
      await empty.query('rollback').catch(() => undefined);
      empty.release();
    }
  });

  it('refuses a line whose asset differs from its account asset', async () => {
    const w = await seedTenant(db.pool);
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ id: string }>(
        `insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence)
         values ($1, 'raw-asset', 'h', 'raw', 'mock') returning id`,
        [w.tenantId],
      );
      await rejects(
        client.query(
          `insert into journal_lines (entry_id, tenant_id, account_id, asset_key, side, units)
           values ($1, $2, $3, 'fiat:EUR', 'debit', 100)`,
          [rows[0]!.id, w.tenantId, w.receivable.id],
        ),
        /foreign key/,
      );
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });

  it('is idempotent: a retry returns the original entry and posts nothing new', async () => {
    const w = await seedTenant(db.pool);
    const first = await transfer(db.pool, w.tenantId, 'idem-1', w.receivable, w.available, 500n);
    const second = await transfer(db.pool, w.tenantId, 'idem-1', w.receivable, w.available, 500n);
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.entryId, first.entryId);
    assert.equal(await count(db.pool, `select count(*) n from journal_entries where tenant_id = $1`, [w.tenantId]), 1);
    await withTenant(db.pool, w.tenantId, async (tx) => assert.equal(await getBalance(tx, w.available), 500n));
  });

  it('rejects the same idempotency key reused with a different request', async () => {
    const w = await seedTenant(db.pool);
    await transfer(db.pool, w.tenantId, 'idem-2', w.receivable, w.available, 500n);
    await rejects(transfer(db.pool, w.tenantId, 'idem-2', w.receivable, w.available, 501n), /different request/);
  });

  it('twelve simultaneous posts with one idempotency key produce exactly one entry', async () => {
    const w = await seedTenant(db.pool);
    const results = await Promise.all(Array.from({ length: 12 }, () => transfer(db.pool, w.tenantId, 'idem-race', w.receivable, w.available, 700n)));
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(results.map((r) => r.entryId)).size, 1);
    await withTenant(db.pool, w.tenantId, async (tx) => assert.equal(await getBalance(tx, w.available), 700n));
  });

  it('rejects units that are not plain positive base-10 integer strings (no silent rounding)', async () => {
    const w = await seedTenant(db.pool);
    for (const bad of ['5.5', '0', '-5', '1e3', ' 7', '007', '']) {
      await rejects(
        withTenant(db.pool, w.tenantId, (tx) =>
          tx.query(`select * from post_entry($1, $2, 'x', 'mock', $3::jsonb)`, [
            w.tenantId,
            `bad-${randomBytes(3).toString('hex')}`,
            JSON.stringify([
              { account_id: w.receivable.id, side: 'debit', units: bad },
              { account_id: w.available.id, side: 'credit', units: bad },
            ]),
          ]),
        ),
        /positive base-10 integer string/,
        );
    }
    // A JSON number is not a string either.
    await rejects(
      withTenant(db.pool, w.tenantId, (tx) =>
        tx.query(`select * from post_entry($1, 'bad-number', 'x', 'mock', $2::jsonb)`, [
          w.tenantId,
          JSON.stringify([
            { account_id: w.receivable.id, side: 'debit', units: 5 },
            { account_id: w.available.id, side: 'credit', units: 5 },
          ]),
        ]),
      ),
      /positive base-10 integer string/,
    );
  });

  it('history is append-only even for the table owner', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 1000n, 'ao-1');
    for (const sql of [
      `update journal_lines set units = 1`,
      `delete from journal_lines`,
      `truncate journal_lines cascade`,
      `update journal_entries set reference = 'edited'`,
      `delete from journal_entries`,
      `truncate journal_entries cascade`,
    ]) {
      await rejects(db.pool.query(sql), /append-only/);
    }
  });

  it('an application role can call post_entry but cannot write the ledger tables directly', async () => {
    const w = await seedTenant(db.pool);
    const role = `ledger_probe_${randomBytes(4).toString('hex')}`;
    await db.pool.query(`create role ${role} nologin`);
    try {
      await db.pool.query(`grant usage on schema public to ${role}`);
      await db.pool.query(`grant execute on function post_entry(uuid, text, text, evidence, jsonb, uuid) to ${role}`);
      const client = await db.pool.connect();
      try {
        const attempt = async (sql: string) => {
          await client.query('begin');
          try {
            await client.query(`set local role ${role}`);
            await client.query(`select set_config('app.tenant_id', $1, true)`, [w.tenantId]);
            await client.query(sql);
          } finally {
            await client.query('rollback');
          }
        };
        await rejects(attempt(`insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence) values ('${w.tenantId}', 'x', 'h', 'r', 'mock')`), /permission denied/);
        await rejects(attempt(`update journal_lines set units = 1`), /permission denied/);
        await rejects(attempt(`delete from journal_lines`), /permission denied/);
        await rejects(attempt(`update account_balances set balance = 999999`), /permission denied/);
        await rejects(attempt(`select * from verify_balances('${w.tenantId}')`), /permission denied/);
        // The sanctioned path works.
        await client.query('begin');
        await client.query(`set local role ${role}`);
        await client.query(`select set_config('app.tenant_id', $1, true)`, [w.tenantId]);
        const { rows } = await client.query(
          `select * from post_entry($1, 'via-role', 'x', 'mock', $2::jsonb)`,
          [
            w.tenantId,
            JSON.stringify([
              { account_id: w.receivable.id, side: 'debit', units: '250' },
              { account_id: w.available.id, side: 'credit', units: '250' },
            ]),
          ],
        );
        assert.equal(rows[0].replayed, false);
        await client.query('commit');
      } finally {
        client.release();
      }
    } finally {
      await db.pool.query(`drop owned by ${role}`);
      await db.pool.query(`drop role ${role}`);
    }
  });

  it('keeps an 18-decimal amount above 9.22 tokens exact (bigint would overflow)', async () => {
    const w = await seedTenant(db.pool, MOCK_WEI, 'wei');
    const units = 100_000_000_000_000_000_001n; // 100.000000000000000001 tokens, far above 2^63
    assert.ok(units > 2n ** 63n);
    await transfer(db.pool, w.tenantId, 'wei-1', w.receivable, w.available, units, MOCK_WEI);
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.available), units);
      assert.deepEqual(await verifyBalances(tx, w.tenantId), []);
    });
    const w2 = await seedTenant(db.pool, MOCK_WEI, 'wei-max');
    await transfer(db.pool, w2.tenantId, 'wei-max', w2.receivable, w2.available, MAX_UNITS, MOCK_WEI);
    await withTenant(db.pool, w2.tenantId, async (tx) => assert.equal(await getBalance(tx, w2.available), MAX_UNITS));
  });

  it('never lets a wallet go negative', async () => {
    const w = await seedTenant(db.pool);
    await fund(db.pool, w, 5000n, 'nn-fund');
    await rejects(transfer(db.pool, w.tenantId, 'nn-spend', w.available, w.receivable, 6000n), /check constraint/);
    await withTenant(db.pool, w.tenantId, async (tx) => assert.equal(await getBalance(tx, w.available), 5000n));
  });

  it('refuses another tenant’s accounts, a mismatched tenant, and a missing tenant declaration', async () => {
    const a = await seedTenant(db.pool, USD, 'a');
    const b = await seedTenant(db.pool, USD, 'b');
    // Tenant A tries to use tenant B's account.
    await rejects(transfer(db.pool, a.tenantId, 'x-tenant', a.receivable, b.available, 100n), /does not exist for this tenant/);
    // Transaction acts for A but names B.
    await rejects(
      withTenant(db.pool, a.tenantId, (tx) =>
        postEntry(tx, { tenantId: b.tenantId, idempotencyKey: 'mismatch', reference: 'x', evidence: 'mock', lines: [
          { account: b.receivable, side: 'debit', amount: usd(1n) },
          { account: b.available, side: 'credit', amount: usd(1n) },
        ] }),
      ),
      /tenant mismatch/,
    );
    // No tenant declared at all: fails closed.
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      await rejects(
        client.query(`select * from post_entry($1, 'no-tenant', 'x', 'mock', $2::jsonb)`, [
          a.tenantId,
          JSON.stringify([
            { account_id: a.receivable.id, side: 'debit', units: '1' },
            { account_id: a.available.id, side: 'credit', units: '1' },
          ]),
        ]),
        /no tenant declared/,
      );
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });

  it('reverses an entry with a compensating entry; both stay visible and balances return', async () => {
    const w = await seedTenant(db.pool);
    const original = await fund(db.pool, w, 10000n, 'rev-orig');
    const reversal = await withTenant(db.pool, w.tenantId, (tx) => reverseEntry(tx, w.tenantId, original.entryId, 'rev-1', 'refund of rev-orig'));
    assert.equal(reversal.replayed, false);
    await withTenant(db.pool, w.tenantId, async (tx) => {
      assert.equal(await getBalance(tx, w.available), 0n);
      assert.equal(await getBalance(tx, w.receivable), 0n);
      assert.deepEqual(await verifyBalances(tx, w.tenantId), []);
    });
    assert.equal(await count(db.pool, `select count(*) n from journal_entries where tenant_id = $1`, [w.tenantId]), 2);
    assert.equal(await count(db.pool, `select count(*) n from journal_entries where reverses_entry_id = $1`, [original.entryId]), 1);
    // Replay is a no-op; a second, different reversal of the same entry is refused.
    const again = await withTenant(db.pool, w.tenantId, (tx) => reverseEntry(tx, w.tenantId, original.entryId, 'rev-1', 'refund of rev-orig'));
    assert.equal(again.replayed, true);
    await rejects(withTenant(db.pool, w.tenantId, (tx) => reverseEntry(tx, w.tenantId, original.entryId, 'rev-2', 'again')), /duplicate key/);
  });

  it('refuses to reverse funds the customer already spent (wallets cannot go negative)', async () => {
    const w = await seedTenant(db.pool);
    const original = await fund(db.pool, w, 10000n, 'spent-orig');
    await transfer(db.pool, w.tenantId, 'spent-out', w.available, w.inFlight, 10000n);
    await rejects(withTenant(db.pool, w.tenantId, (tx) => reverseEntry(tx, w.tenantId, original.entryId, 'spent-rev', 'refund')), /check constraint/);
  });

  it('opposite-order postings on the same accounts never deadlock', async () => {
    const w = await seedTenant(db.pool);
    const work = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? transfer(db.pool, w.tenantId, `dl-${i}`, w.receivable, w.fees, 10n)
        : transfer(db.pool, w.tenantId, `dl-${i}`, w.fees, w.receivable, 10n),
    );
    const settled = await Promise.allSettled(work);
    assert.deepEqual(settled.filter((s) => s.status === 'rejected'), []);
    await withTenant(db.pool, w.tenantId, async (tx) => assert.deepEqual(await verifyBalances(tx, w.tenantId), []));
  });
});
