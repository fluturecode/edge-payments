import type { Pool, Tx } from '@edge-payments/ledger';
import { backoffMs, type BackoffOptions } from './backoff.ts';
import type { Clock } from './clock.ts';
import { inTransaction, type TransactionOptions } from './db.ts';
import { claimInbox, type InboxItem } from './inbox.ts';
import { complete, markDead, release, type WorkTable } from './leases.ts';
import { claimOutbox, type OutboxItem } from './outbox.ts';

/** What a handler decides about the row it was given. */
export type Disposition =
  | { readonly kind: 'done'; readonly note?: string }
  /** Not yet: try again after `delayMs` (for example a webhook that arrived before the leg it refers to has recorded its submit result). */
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
  /** The handler threw: the row was put back for a later attempt. */
  failed: number;
  /** Our lease had been taken over by the time we finished: the result was discarded. */
  leaseLost: number;
}

type Item = OutboxItem | InboxItem;

/** Atomic style: the handler's writes and the row's completion commit together, or neither does. Use it when no network call is involved. */
export type Handler<I extends Item> = (tx: Tx, item: I) => Promise<Disposition>;

/** Opens a transaction for the item's tenant, on demand. Nothing is held open between calls. */
export interface Scope {
  readonly tenantId: string;
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/**
 * Staged style: for handlers that call a provider. No database transaction is open during the call, and the handler commits its own
 * "I am about to call" marker first (`scope.run`). The row is finished afterwards in a separate, fenced transaction, so a handler must be
 * safe to run twice: every write it makes is a compare-and-set on state, never a blind overwrite.
 */
export type StagedHandler<I extends Item> = (item: I, scope: Scope) => Promise<Disposition>;

export interface Hooks<I extends Item> {
  /** Called inside the tenant transaction when a row is given up on, so related state (for example the leg) can be moved to EXCEPTION atomically. */
  readonly onDead?: (tx: Tx, item: I, note: string) => Promise<void>;
}

/**
 * Stands in for the process being killed. Throw it from a handler to simulate a crash: the row is NOT released or retried, so it stays
 * leased until the lease expires, exactly as it would if the worker had died. Used by tests and the walkthrough.
 */
export class SimulatedCrash extends Error {
  constructor(message = 'simulated crash') {
    super(message);
    this.name = 'SimulatedCrash';
  }
}

class LeaseLost extends Error {}

const DEFAULTS = { leaseMs: 30_000, batchSize: 10, maxAttempts: 8 } as const;

type Mode<I extends Item> = { readonly atomic: Handler<I> } | { readonly staged: StagedHandler<I> };

async function processBatch<I extends Item>(
  options: WorkerOptions,
  table: WorkTable,
  claimRows: (tx: Tx, o: { owner: string; limit: number; leaseMs: number; now: Date }) => Promise<I[]>,
  mode: Mode<I>,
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

  /** Finish the row according to the handler's decision. Returns false if our lease was taken over (nothing is changed then). */
  const finish = async (tx: Tx, item: I, d: Disposition): Promise<boolean> => {
    const now = clock.now();
    if (d.kind === 'done') return complete(tx, table, item.id, item.leaseToken, now, d.note);
    if (d.kind === 'retry') return release(tx, table, item.id, item.leaseToken, now, new Date(now.getTime() + d.delayMs), d.note);
    const owned = await markDead(tx, table, item.id, item.leaseToken, now, d.note);
    if (owned) await hooks.onDead?.(tx, item, d.note);
    return owned;
  };
  const exhausted = (item: I): Disposition | undefined => (item.attempts > maxAttempts ? { kind: 'dead', note: `gave up after ${item.attempts - 1} attempts` } : undefined);
  const tally = (d: Disposition) => {
    if (d.kind === 'done') result.done += 1;
    else if (d.kind === 'retry') result.retried += 1;
    else result.dead += 1;
  };

  // 2. Do each item's work in transactions scoped to its own tenant.
  for (const item of items) {
    const scoped: TransactionOptions = { tenantId: item.tenantId, ...(role === undefined ? {} : { role }) };
    try {
      if ('atomic' in mode) {
        const d = await inTransaction(pool, scoped, async (tx) => {
          const decided = exhausted(item) ?? (await mode.atomic(tx, item));
          // Our lease was taken over (we were too slow). Roll back everything the handler did rather than act on a row we no longer own.
          if (!(await finish(tx, item, decided))) throw new LeaseLost();
          return decided;
        });
        tally(d);
      } else {
        const scope: Scope = { tenantId: item.tenantId, run: (fn) => inTransaction(pool, scoped, fn) };
        const decided = exhausted(item) ?? (await mode.staged(item, scope));
        const owned = await inTransaction(pool, scoped, (tx) => finish(tx, item, decided));
        if (!owned) throw new LeaseLost();
        tally(decided);
      }
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error; // the "process" died: leave every claimed row exactly as it is
      if (error instanceof LeaseLost) {
        result.leaseLost += 1;
        continue;
      }
      // The handler threw. Put the row back with a delay, in a fresh transaction. (In atomic style its writes were rolled back already.)
      const note = `handler error: ${(error as Error).message}`;
      const giveUp = item.attempts >= maxAttempts;
      const now = clock.now();
      await inTransaction(pool, scoped, async (tx) => {
        const owned = giveUp
          ? await markDead(tx, table, item.id, item.leaseToken, now, note)
          : await release(tx, table, item.id, item.leaseToken, now, new Date(now.getTime() + backoffMs(item.attempts, options.backoff)), note);
        if (owned && giveUp) await hooks.onDead?.(tx, item, note);
      });
      result.failed += 1;
    }
  }
  return result;
}

/** Claim and process one batch of outbox rows (our calls to providers), atomic style. */
export function processOutbox(options: WorkerOptions, handler: Handler<OutboxItem>, hooks: Hooks<OutboxItem> = {}): Promise<BatchResult> {
  return processBatch(options, 'outbox', claimOutbox, { atomic: handler }, hooks);
}

/** Claim and process one batch of outbox rows, staged style (for handlers that call a provider). */
export function processOutboxStaged(options: WorkerOptions, handler: StagedHandler<OutboxItem>, hooks: Hooks<OutboxItem> = {}): Promise<BatchResult> {
  return processBatch(options, 'outbox', claimOutbox, { staged: handler }, hooks);
}

/** Claim and process one batch of inbox rows (provider events), atomic style. */
export function processInbox(options: WorkerOptions, handler: Handler<InboxItem>, hooks: Hooks<InboxItem> = {}): Promise<BatchResult> {
  return processBatch(options, 'inbox', claimInbox, { atomic: handler }, hooks);
}

/** Claim and process one batch of inbox rows, staged style. */
export function processInboxStaged(options: WorkerOptions, handler: StagedHandler<InboxItem>, hooks: Hooks<InboxItem> = {}): Promise<BatchResult> {
  return processBatch(options, 'inbox', claimInbox, { staged: handler }, hooks);
}
