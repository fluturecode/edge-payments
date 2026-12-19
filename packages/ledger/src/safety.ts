import type { Pool, Tx } from './db.ts';

/**
 * Startup check (ADR-005): the application must not connect as a superuser or as a role with BYPASSRLS, because either one
 * ignores every row-level policy and the ledger's guarantees. Call this once at boot and refuse to run if it throws.
 */
export async function assertSafeRuntimeRole(db: Pool | Tx): Promise<void> {
  const { rows } = await db.query<{ role: string; rolsuper: boolean; rolbypassrls: boolean }>(
    'select current_user as role, r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname = current_user',
  );
  const row = rows[0];
  if (!row) throw new Error('cannot determine the connected database role');
  if (row.rolsuper) throw new Error(`refusing to run: connected as superuser "${row.role}", which bypasses row-level security`);
  if (row.rolbypassrls) throw new Error(`refusing to run: role "${row.role}" has BYPASSRLS, which bypasses row-level security`);
}
