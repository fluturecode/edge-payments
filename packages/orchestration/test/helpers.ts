import { randomBytes } from 'node:crypto';
import { makeAmount, USD } from '@edge-payments/domain';
import { createTenant, type Pool, type Tx } from '@edge-payments/ledger';
import { createScratchDatabase, type ScratchDatabase } from '@edge-payments/ledger/testing';
import { createLeg, inTransaction, type Leg, type NewLeg } from '../src/index.ts';

export type TestDb = ScratchDatabase;

/** A fresh, fully migrated database per test file. Needs the local database: pnpm db:up. */
export function createTestDb(): Promise<TestDb> {
  return createScratchDatabase('orch_test');
}

export async function newTenant(pool: Pool, label = 'a'): Promise<string> {
  const client = await pool.connect();
  try {
    return await createTenant(client, `tenant-${label}-${randomBytes(3).toString('hex')}`);
  } finally {
    client.release();
  }
}

export const usd = (units: bigint) => makeAmount(USD, units);

/** Create a leg as the administrator (setup only; assertions run as restricted roles). */
export function newLeg(pool: Pool, tenantId: string, overrides: Partial<NewLeg> = {}): Promise<Leg> {
  return inTransaction(pool, { tenantId }, async (tx) => {
    const { leg } = await createLeg(tx, {
      tenantId,
      requestKey: overrides.requestKey ?? `req-${randomBytes(6).toString('hex')}`,
      kind: overrides.kind ?? 'local_payout',
      provider: overrides.provider ?? 'mock',
      evidence: overrides.evidence ?? 'mock',
      amount: overrides.amount ?? usd(2_500n),
      ...(overrides.intentId !== undefined ? { intentId: overrides.intentId } : {}),
    });
    return leg;
  });
}

export type Attempt = { rows: number; data: Record<string, unknown>[] } | { error: string };

/**
 * Run one statement as a restricted role (optionally for a tenant) and ALWAYS roll back. Returns what happened instead of throwing,
 * so a test can assert on a refusal.
 */
export async function attempt(
  pool: Pool,
  who: { role: 'app_rw' | 'worker' | 'readonly' | 'migrator'; tenantId: string | null },
  sql: string,
  params: unknown[] = [],
): Promise<Attempt> {
  const tx = await pool.connect();
  try {
    await tx.query('begin');
    await tx.query(`set local role ${who.role}`);
    if (who.tenantId !== null) await tx.query(`select set_config('app.tenant_id', $1, true)`, [who.tenantId]);
    try {
      const result = await tx.query(sql, params);
      return { rows: result.rowCount ?? 0, data: result.rows };
    } catch (error) {
      return { error: (error as Error).message };
    }
  } finally {
    await tx.query('rollback').catch(() => undefined);
    tx.release();
  }
}

export function assertRefused(result: Attempt, pattern: RegExp, message: string): void {
  if (!('error' in result)) throw new Error(`${message}: expected a refusal matching ${pattern}, but it succeeded (${result.rows} rows)`);
  if (!pattern.test(result.error)) throw new Error(`${message}: expected a refusal matching ${pattern}, got: ${result.error}`);
}

export async function scalar(pool: Pool | Tx, sql: string, params: unknown[] = []): Promise<string> {
  const { rows } = await pool.query<{ v: string }>(sql, params);
  return String(rows[0]!.v);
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
