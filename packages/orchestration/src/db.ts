import type { Pool, Tx } from '@edge-payments/ledger';

const ROLE_NAME = /^[a-z_][a-z0-9_]*$/;

export interface TransactionOptions {
  /** Tenant the transaction acts for. Omit for the worker's cross-tenant claim, which the database only permits on outbox and inbox. */
  readonly tenantId?: string;
  /**
   * Drop to this database role for the transaction (`set local role`). In production the login role is already a member of
   * `app_rw` or `worker`; tests and the walkthrough connect as the administrator and use this to prove the restricted role is enough.
   */
  readonly role?: string;
}

/** One transaction, optionally as a restricted role and for a declared tenant. Rolls back on any error. */
export async function inTransaction<T>(pool: Pool, options: TransactionOptions, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (options.role !== undefined && !ROLE_NAME.test(options.role)) throw new Error('invalid role name');
  const tx = await pool.connect();
  try {
    await tx.query('begin');
    if (options.role !== undefined) await tx.query(`set local role ${options.role}`);
    if (options.tenantId !== undefined) await tx.query(`select set_config('app.tenant_id', $1, true)`, [options.tenantId]);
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
