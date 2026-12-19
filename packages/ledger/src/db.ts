import pg from 'pg';

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;

/**
 * A pool for the ledger database. node-postgres returns `numeric` as a string, which is what we want:
 * amounts are parsed to BigInt centrally (see `units.ts`) and never pass through a JavaScript number.
 */
export function createPool(connectionString: string, max = 10): Pool {
  return new pg.Pool({ connectionString, max });
}

/**
 * Run `fn` in one transaction that declares which tenant it acts for. `set_config(..., true)` is transaction-local,
 * so the tenant can never leak to the next user of a pooled connection. Rolls back on any error.
 */
export async function withTenant<T>(pool: Pool, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('begin');
    await tx.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn(tx);
    await tx.query('commit');
    return result;
  } catch (error) {
    await tx.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }
}
