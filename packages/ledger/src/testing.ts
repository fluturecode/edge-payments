// Test and tooling support, deliberately NOT exported from the package root: production code must never import this.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPool, type Pool } from './db.ts';
import { migrate } from './migrate.ts';

/**
 * Database roles belong to the whole cluster, but the advisory lock inside `migrate()` only covers one database, and every scratch database is a
 * different one. Without this lock, test files that start together on a fresh cluster all see "the roles do not exist yet" and race to create
 * them (duplicate key on pg_authid). This lock lives in the shared admin database, so it serializes creation across every test process.
 */
const CLUSTER_SETUP_LOCK = 724_002;

export const DEFAULT_ADMIN_URL = process.env['EDGE_TEST_DATABASE_URL'] ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

export interface ScratchDatabase {
  readonly pool: Pool;
  readonly name: string;
  readonly url: string;
  close(): Promise<void>;
}

/** A fresh, fully migrated database, so tests never share state. Needs the local database: pnpm db:up. */
export async function createScratchDatabase(prefix = 'ledger_test', adminUrl: string = DEFAULT_ADMIN_URL): Promise<ScratchDatabase> {
  const name = `${prefix}_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(`Cannot reach the test database at ${adminUrl}. Start it with: pnpm db:up (${(error as Error).message})`);
  }
  const url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
  const pool = createPool(url, 30);
  try {
    await admin.query('select pg_advisory_lock($1)', [CLUSTER_SETUP_LOCK]);
    await admin.query(`create database ${name}`);
    await migrate(pool);
  } catch (error) {
    // Do not leave a half-built database or open connections behind.
    await pool.end().catch(() => undefined);
    await admin.query(`drop database if exists ${name} with (force)`).catch(() => undefined);
    throw error;
  } finally {
    await admin.query('select pg_advisory_unlock($1)', [CLUSTER_SETUP_LOCK]).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  return {
    pool,
    name,
    url,
    async close() {
      await pool.end();
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}
