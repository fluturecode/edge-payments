import { randomBytes } from 'node:crypto';
import { makeAmount, USD } from '@edge-payments/domain';
import { createTenant, getBalance, postEntry, verifyBalances, withTenant, type Pool } from '@edge-payments/ledger';
import { createScratchDatabase, type ScratchDatabase } from '@edge-payments/ledger/testing';
import {
  ensureWalletAccounts,
  ingestWebhook,
  inTransaction,
  ManualClock,
  runUntilIdle,
  startPayout,
  startTopUp,
  type Deps,
  type OrchestratorConfig,
  type Started,
  type WalletAccounts,
} from '@edge-payments/orchestration';
import type { Delivery, MockProvider } from '@edge-payments/providers-mock';
import { createMockSlice } from '../src/index.ts';

export type TestDb = ScratchDatabase;
const opened: TestDb[] = [];

/**
 * Every world gets its own database unless one is passed in. The worker claims across ALL tenants (that is its job), so tests that share a
 * database would process each other's leftover work. Cross-tenant tests share one on purpose, via `db`.
 */
async function database(): Promise<TestDb> {
  const db = await createScratchDatabase('slice_test');
  opened.push(db);
  return db;
}

export async function closeAll(): Promise<void> {
  await Promise.all(opened.splice(0).map((d) => d.close()));
}

export const usd = (units: bigint) => makeAmount(USD, units);

export interface World {
  readonly db: TestDb;
  readonly pool: Pool;
  readonly clock: ManualClock;
  readonly provider: MockProvider;
  readonly tenantId: string;
  readonly accounts: WalletAccounts;
  deps: Deps;
}

/** A tenant with a wallet whose spendable balance is `funds`, a mock provider, and a clock that only moves when the test moves it. */
export async function newWorld(options: { db?: TestDb; funds?: bigint; config?: Partial<OrchestratorConfig> } = {}): Promise<World> {
  const db = options.db ?? (await database());
  const clock = new ManualClock();
  const { deps, provider } = createMockSlice({
    clock,
    config: { lookupDelayMs: 5_000, parkDelayMs: 2_000, maxInconclusiveLookups: 3, holdWindowMs: { card_collection: 60_000 }, ...options.config },
  });
  const client = await db.pool.connect();
  let tenantId: string;
  try {
    tenantId = await createTenant(client, `tenant-${randomBytes(3).toString('hex')}`);
  } finally {
    client.release();
  }
  const accounts = await inTransaction(db.pool, { tenantId }, (tx) => ensureWalletAccounts(tx, tenantId, 'cust1', 'mock', USD));
  if (options.funds !== undefined && options.funds > 0n) {
    await withTenant(db.pool, tenantId, (tx) =>
      postEntry(tx, {
        tenantId,
        idempotencyKey: `seed-${randomBytes(4).toString('hex')}`,
        reference: 'seed funding',
        evidence: 'mock',
        lines: [
          { account: accounts.receivable, side: 'debit', amount: usd(options.funds!) },
          { account: accounts.available, side: 'credit', amount: usd(options.funds!) },
        ],
      }),
    );
  }
  return { db, pool: db.pool, clock, provider, tenantId, accounts, deps };
}

const asApp = { role: 'app_rw' } as const;

export const payout = (w: World, key: string, units: bigint, extra: { provider?: string } = {}): Promise<Started> =>
  startPayout(w.pool, w.deps, { tenantId: w.tenantId, requestKey: key, wallet: 'cust1', provider: extra.provider ?? 'mock', amount: usd(units), ...asApp });

export const topUp = (w: World, key: string, units: bigint): Promise<Started> =>
  startTopUp(w.pool, w.deps, { tenantId: w.tenantId, requestKey: key, wallet: 'cust1', provider: 'mock', amount: usd(units), ...asApp });

/** Run the worker (as the restricted `worker` role) until nothing more is claimable at the clock's current time. */
export const drain = (w: World, options: { maxAttempts?: number } = {}) =>
  runUntilIdle(w.deps, { pool: w.pool, workerId: 'w1', role: 'worker', leaseMs: 30_000, ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}) });

/** Move the clock, then drain. */
export async function tick(w: World, ms: number): Promise<void> {
  w.clock.advance(ms);
  await drain(w);
}

export const deliver = (w: World, d: Delivery) =>
  ingestWebhook(w.pool, { adapter: w.provider, tenantId: w.tenantId, raw: d.raw, headers: d.headers, clock: w.clock, role: 'app_rw' });

export async function balances(w: World) {
  return withTenant(w.pool, w.tenantId, async (tx) => ({
    available: await getBalance(tx, w.accounts.available),
    pending: await getBalance(tx, w.accounts.pending),
    reserved: await getBalance(tx, w.accounts.reserved),
    inFlight: await getBalance(tx, w.accounts.inFlight),
    cash: await getBalance(tx, w.accounts.cash),
    receivable: await getBalance(tx, w.accounts.receivable),
    fees: await getBalance(tx, w.accounts.fees),
  }));
}

/** Debits equal credits across the tenant, and every stored balance equals the sum of its lines. Throws if the book is not sound. */
export async function assertBookSound(w: World): Promise<void> {
  const { rows } = await w.pool.query<{ d: string; c: string }>(
    `select coalesce(sum(units) filter (where side = 'debit'), 0)::text d, coalesce(sum(units) filter (where side = 'credit'), 0)::text c from journal_lines where tenant_id = $1`,
    [w.tenantId],
  );
  if (rows[0]!.d !== rows[0]!.c) throw new Error(`the book does not balance: debits ${rows[0]!.d}, credits ${rows[0]!.c}`);
  const bad = await withTenant(w.pool, w.tenantId, (tx) => verifyBalances(tx, w.tenantId));
  if (bad.length) throw new Error(`stored balances disagree with the entries for ${bad.length} account(s)`);
}

export async function one<T = string>(w: World, sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await w.pool.query<{ v: T }>(sql, params);
  return rows[0]!.v;
}

export const legStatus = (w: World, legId: string) => one(w, 'select status::text v from legs where id = $1', [legId]);
export const intentStatus = (w: World, intentId: string) => one(w, 'select status::text v from intents where id = $1', [intentId]);
export const countEntries = (w: World, like: string) => one(w, `select count(*)::text v from journal_entries where tenant_id = $1 and idempotency_key like $2`, [w.tenantId, like]);
export const outboxStatuses = async (w: World, kind?: string) =>
  (await w.pool.query<{ kind: string; status: string }>(`select kind, status::text from outbox where tenant_id = $1 ${kind ? `and kind = '${kind}'` : ''} order by created_at`, [w.tenantId])).rows;
