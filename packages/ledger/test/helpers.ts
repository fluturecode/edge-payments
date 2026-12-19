import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { USD, EUR, MOCK_WEI, MOCK_USDC, type AssetId } from '@edge-payments/domain';
import { createAccount, createPool, createTenant, migrate, withTenant, type Account, type Pool } from '../src/index.ts';

const ADMIN_URL = process.env['EDGE_TEST_DATABASE_URL'] ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

export interface TestDb {
  readonly pool: Pool;
  readonly name: string;
  readonly url: string;
  close(): Promise<void>;
}

/** A fresh, fully migrated database per test file, so tests never share state. Needs `docker compose up -d --wait`. */
export async function createTestDb(): Promise<TestDb> {
  const name = `ledger_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(`Cannot reach the test database at ${ADMIN_URL}. Start it with: docker compose up -d --wait (${(error as Error).message})`);
  }
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  const pool = createPool(url, 30);
  await migrate(pool);
  return {
    pool,
    name,
    url,
    async close() {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

export { USD, EUR, MOCK_WEI, MOCK_USDC };

export interface Wallet {
  tenantId: string;
  available: Account;
  pending: Account;
  reserved: Account;
  receivable: Account;
  inFlight: Account;
  fees: Account;
}

/** A tenant with the accounts used in the accounting policy's flows, all in one asset. */
export async function seedTenant(pool: Pool, asset: AssetId = USD, label = 'a'): Promise<Wallet> {
  const admin = await pool.connect();
  let tenantId: string;
  try {
    tenantId = await createTenant(admin, `tenant-${label}-${randomBytes(3).toString('hex')}`);
  } finally {
    admin.release();
  }
  return withTenant(pool, tenantId, async (tx) => ({
    tenantId,
    available: await createAccount(tx, { tenantId, code: 'liabilities:wallet:available:cust1', asset, kind: 'liability', nonNegative: true }),
    pending: await createAccount(tx, { tenantId, code: 'liabilities:wallet:pending:cust1', asset, kind: 'liability', nonNegative: true }),
    reserved: await createAccount(tx, { tenantId, code: 'liabilities:wallet:reserved:cust1', asset, kind: 'liability', reservedPool: true }),
    receivable: await createAccount(tx, { tenantId, code: 'assets:provider_receivable:mock', asset, kind: 'asset' }),
    inFlight: await createAccount(tx, { tenantId, code: 'liabilities:payout_in_flight', asset, kind: 'liability' }),
    fees: await createAccount(tx, { tenantId, code: 'expenses:processing_fees:mock', asset, kind: 'expense' }),
  }));
}

/** Rejects with an error whose message matches, and fails the test if it resolves. */
export async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const message = (error as Error).message;
    if (!pattern.test(message)) throw new Error(`expected error matching ${pattern}, got: ${message}`);
    return;
  }
  throw new Error(`expected rejection matching ${pattern}, but it succeeded`);
}

import { makeAmount } from '@edge-payments/domain';
import { postEntry, type Line, type PostResult } from '../src/index.ts';

export const usd = (units: bigint) => makeAmount(USD, units);

/** Post a two-line entry: debit one account, credit another, same amount. */
export function transfer(
  pool: Pool,
  tenantId: string,
  key: string,
  debit: Account,
  credit: Account,
  units: bigint,
  asset: AssetId = USD,
): Promise<PostResult> {
  const amount = makeAmount(asset, units);
  const lines: Line[] = [
    { account: debit, side: 'debit', amount },
    { account: credit, side: 'credit', amount },
  ];
  return withTenant(pool, tenantId, (tx) => postEntry(tx, { tenantId, idempotencyKey: key, reference: `test ${key}`, evidence: 'mock', lines }));
}

/** Credit a customer's available balance from the provider receivable (a stand-in for a settled top-up). */
export function fund(pool: Pool, w: Wallet, units: bigint, key: string): Promise<PostResult> {
  return transfer(pool, w.tenantId, key, w.receivable, w.available, units);
}

export async function count(pool: Pool, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(sql, params);
  return Number(rows[0]!.n);
}

/** Deterministic pseudo-random numbers so a failing sequence can be replayed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type RuntimeRole = 'app_rw' | 'worker' | 'readonly' | 'migrator';

/**
 * Run `fn` as a database role, optionally acting for a tenant, inside a transaction that is rolled back unless `commit` is set.
 * `tenantId: null` means no tenant is declared, which must fail closed.
 */
export async function asRole<T>(
  pool: Pool,
  role: RuntimeRole,
  tenantId: string | null,
  fn: (tx: import('../src/index.ts').Tx) => Promise<T>,
  options: { commit?: boolean } = {},
): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('begin');
    await tx.query(`set local role ${role}`);
    if (tenantId !== null) await tx.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn(tx);
    await tx.query(options.commit ? 'commit' : 'rollback');
    return result;
  } catch (error) {
    await tx.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }
}

/** What happened when a statement ran as a restricted role: how many rows it touched, or the error it raised. */
export async function outcome(tx: import('../src/index.ts').Tx, sql: string, params: unknown[] = []): Promise<{ rows: number } | { error: string }> {
  await tx.query('savepoint attempt');
  try {
    const result = await tx.query(sql, params);
    await tx.query('release savepoint attempt');
    return { rows: result.rowCount ?? 0 };
  } catch (error) {
    await tx.query('rollback to savepoint attempt');
    return { error: (error as Error).message };
  }
}
