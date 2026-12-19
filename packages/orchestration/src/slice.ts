import type { Pool } from '@edge-payments/ledger';
import type { Deps } from './config.ts';
import { inboxHandler, outboxHandler, outboxHooks } from './handlers.ts';
import { processInbox, processOutboxStaged, type BatchResult, type WorkerOptions } from './worker.ts';

export interface Drained {
  rounds: number;
  outbox: BatchResult;
  inbox: BatchResult;
}

const empty = (): BatchResult => ({ claimed: 0, done: 0, retried: 0, dead: 0, failed: 0, leaseLost: 0 });
const add = (a: BatchResult, b: BatchResult): void => {
  for (const k of Object.keys(a) as (keyof BatchResult)[]) a[k] += b[k];
};

/**
 * Run the worker until nothing more is claimable at the clock's current time (rows delayed into the future wait for the clock to reach them).
 * The long-running worker process will call the same two functions on a timer; this is the deterministic version for tests and the walkthrough.
 */
export async function runUntilIdle(deps: Deps, options: Omit<WorkerOptions, 'clock'>, maxRounds = 50): Promise<Drained> {
  const worker: WorkerOptions = { ...options, clock: deps.clock };
  const total: Drained = { rounds: 0, outbox: empty(), inbox: empty() };
  for (let round = 0; round < maxRounds; round += 1) {
    const outbox = await processOutboxStaged(worker, outboxHandler(deps), outboxHooks(deps));
    const inbox = await processInbox(worker, inboxHandler(deps));
    add(total.outbox, outbox);
    add(total.inbox, inbox);
    total.rounds += 1;
    if (outbox.claimed === 0 && inbox.claimed === 0) return total;
  }
  throw new Error(`the worker was still finding work after ${maxRounds} rounds`);
}

export type { Pool };
