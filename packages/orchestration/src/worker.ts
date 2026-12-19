import type { Pool, Tx } from '@edge-payments/ledger';
import { backoffMs, type BackoffOptions } from './backoff.ts';
import type { Clock } from './clock.ts';
import { inTransaction } from './db.ts';
import { claimInbox, type InboxItem } from './inbox.ts';
import { complete, markDead, release, type WorkTable } from './leases.ts';
import { claimOutbox, type OutboxItem } from './outbox.ts';

/** What a handler decides about the row it was given. */
export type Disposition =
  | { readonly kind: 'done'; readonly note?: string }
  /** Not yet: try again after `delayMs` (for example a webhook that arrived before the leg it refers to is known). */
  | { readonly kind: 'retry'; readonly delayMs: number; readonly note: string }
  | { readonly kind: 'dead'; readonly note: string };

export interface WorkerOptions {
  readonly pool: Pool;
  readonly clock: Clock;
  /** Names this worker in lease records, for operators. */
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly batchSize?: number;
  /** After this many claims of one row, stop calling the handler and give the row up (DEAD). Protects against a poison row that crashes every worker. */
  readonly maxAttempts?: number;
  readonly backoff?: BackoffOptions;
  /** Database role to drop to for each transaction. Production logins are already members of `worker`; tests connect as the administrator and pass 'worker'. */
  readonly role?: string;
}

export interface BatchResult {
  claimed: number;
  done: number;
  retried: number;
  dead: number;
  /** The handler threw: its effects were rolled back and the row was put back for a later attempt. */
  failed: number;
  /** Our lease had been taken over by the time we finished: the result was discarded. */
  leaseLost: number;
}

type Item = OutboxItem | InboxItem;
export type Handler<I extends Item> = (tx: Tx, item: I) => Promise<Disposition>;

export interface Hooks<I extends Item> {
  /** Called inside the tenant transaction when a row is given up on, so related state (for example the leg) can be moved to EXCEPTION atomically. */
  readonly onDead?: (tx: Tx, item: I, note: string) => Promise<void>;
}

class LeaseLost extends Error {}

const DEFAULTS = { leaseMs: 30_000, batchSize: 10, maxAttempts: 8 } as const;

async function processBatch<I extends Item>(
  options: WorkerOptions,
  table: WorkTable,
  claimRows: (tx: Tx, o: { owner: string; limit: number; leaseMs: number; now: Date }) => Promise<I[]>,
  handler: Handler<I>,
  hooks: Hooks<I>,
): Promise<BatchResult> {
  const { pool, clock } = options;
  const role = options.role;
  const maxAttempts = options.maxAttempts ?? DEFAULTS.maxAttempts;
  const result: BatchResult = { claimed: 0, done: 0, retried: 0, dead: 0, failed: 0, leaseLost: 0 };

  // 1. Claim across tenants (the only cross-tenant thing the worker may do) and COMMIT, so the lease is visible to every other worker.
  const items = await inTransaction(pool, role === undefined ? {} : { role }, (tx) =>
    claimRows(tx, {
      owner: options.workerId,
      limit: options.batchSize ?? DEFAULTS.batchSize,
      leaseMs: options.leaseMs ?? DEFAULTS.leaseMs,
      now: clock.now(),
    }),
  );
  result.claimed = items.length;

  // 2. Do each item's work in a transaction scoped to its own tenant. The handler's effects and the row's completion commit together.
  for (const item of items) {
    const scoped = { tenantId: item.tenantId, ...(role === undefined ? {} : { role }) };
    try {
      const disposition = await inTransaction(pool, scoped, async (tx) => {
        let d: Disposition;
        if (item.attempts > maxAttempts) {
          d = { kind: 'dead', note: `gave up after ${item.attempts - 1} attempts` };
        } else {
          d = await handler(tx, item);
        }
        const now = clock.now();
        let owned: boolean;
        if (d.kind === 'done') {
          owned = await complete(tx, table, item.id, item.leaseToken, now, d.note);
        } else if (d.kind === 'retry') {
          owned = await release(tx, table, item.id, item.leaseToken, now, new Date(now.getTime() + d.delayMs), d.note);
        } else {
          owned = await markDead(tx, table, item.id, item.leaseToken, now, d.note);
          if (owned) await hooks.onDead?.(tx, item, d.note);
        }
        // Our lease was taken over (we were too slow). Roll back everything the handler did rather than act on a row we no longer own.
        if (!owned) throw new LeaseLost();
        return d;
      });
      if (disposition.kind === 'done') result.done += 1;
      else if (disposition.kind === 'retry') result.retried += 1;
      else result.dead += 1;
    } catch (error) {
      if (error instanceof LeaseLost) {
        result.leaseLost += 1;
        continue;
      }
      // The handler threw: its transaction rolled back, so nothing it did is visible. Put the row back with a delay, in a fresh transaction.
      const note = `handler error: ${(error as Error).message}`;
      const now = clock.now();
      const giveUp = item.attempts >= maxAttempts;
      await inTransaction(pool, scoped, async (tx) => {
        const owned = giveUp ? await markDead(tx, table, item.id, item.leaseToken, now, note) : await release(tx, table, item.id, item.leaseToken, now, new Date(now.getTime() + backoffMs(item.attempts, options.backoff)), note);
        if (owned && giveUp) await hooks.onDead?.(tx, item, note);
      });
      result.failed += 1;
    }
  }
  return result;
}

/** Claim and process one batch of outbox rows (our calls to providers). */
export function processOutbox(options: WorkerOptions, handler: Handler<OutboxItem>, hooks: Hooks<OutboxItem> = {}): Promise<BatchResult> {
  return processBatch(options, 'outbox', claimOutbox, handler, hooks);
}

/** Claim and process one batch of inbox rows (provider events). */
export function processInbox(options: WorkerOptions, handler: Handler<InboxItem>, hooks: Hooks<InboxItem> = {}): Promise<BatchResult> {
  return processBatch(options, 'inbox', claimInbox, handler, hooks);
}
