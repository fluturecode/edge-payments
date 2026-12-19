// Walkthrough scenarios for the payment lifecycle: payouts through the outbox, the mock provider's failure modes, and webhooks.
// Everything here is the real orchestration code, the real ledger and a real Postgres; only the provider is the scripted mock.
import { randomBytes } from 'node:crypto';
import { defaultAssetRegistry, formatDecimal, makeAmount, USD } from '../../packages/domain/src/index.ts';
import { createTenant, getBalance, postEntry, withTenant, type Pool } from '../../packages/ledger/src/index.ts';
import {
  ensureWalletAccounts,
  ingestWebhook,
  inTransaction,
  ManualClock,
  runUntilIdle,
  SimulatedCrash,
  startPayout,
  type Deps,
  type Started,
  type WalletAccounts,
} from '../../packages/orchestration/src/index.ts';
import { createMockSlice } from '../../apps/worker/src/index.ts';
import { duplicated, reversed, tampered, type Delivery, type MockProvider } from '../../packages/providers/mock/src/index.ts';
import type { Runtime, Scenario } from './scenarios.ts';

const say = (text = '') => console.log(text);
const money = (cents: bigint) => `${cents < 0n ? '-' : ''}USD ${formatDecimal(makeAmount(USD, cents < 0n ? -cents : cents), defaultAssetRegistry)}`;
const EVIDENCE_NOTE = 'the provider is the scripted mock; nothing external is called. The ledger, database and worker are real.';

interface Story {
  readonly pool: Pool;
  readonly deps: Deps;
  readonly clock: ManualClock;
  readonly provider: MockProvider;
  readonly tenantId: string;
  readonly accounts: WalletAccounts;
  readonly showCalls: boolean;
}

async function begin(rt: Runtime, funds: bigint, config: { maxInconclusiveLookups?: number } = {}): Promise<Story> {
  const clock = new ManualClock();
  const { deps, provider } = createMockSlice({ clock, config: { lookupDelayMs: 5_000, parkDelayMs: 2_000, ...config } });
  const client = await rt.pool.connect();
  let tenantId: string;
  try {
    tenantId = await createTenant(client, `walkthrough-${randomBytes(3).toString('hex')}`);
  } finally {
    client.release();
  }
  const accounts = await inTransaction(rt.pool, { tenantId }, (tx) => ensureWalletAccounts(tx, tenantId, 'cust1', 'mock', USD));
  await withTenant(rt.pool, tenantId, (tx) =>
    postEntry(tx, {
      tenantId,
      idempotencyKey: 'seed',
      reference: 'seed funding',
      evidence: 'mock',
      lines: [
        { account: accounts.receivable, side: 'debit', amount: makeAmount(USD, funds) },
        { account: accounts.available, side: 'credit', amount: makeAmount(USD, funds) },
      ],
    }),
  );
  return { pool: rt.pool, deps, clock, provider, tenantId, accounts, showCalls: rt.showCalls };
}

const drain = (s: Story, deps: Deps = s.deps) => runUntilIdle(deps, { pool: s.pool, workerId: 'worker-1', role: 'worker', leaseMs: 30_000 });

async function tick(s: Story, ms: number): Promise<void> {
  s.clock.advance(ms);
  await drain(s);
}

const pay = (s: Story, key: string, units: bigint): Promise<Started> =>
  startPayout(s.pool, s.deps, { tenantId: s.tenantId, requestKey: key, wallet: 'cust1', provider: 'mock', amount: makeAmount(USD, units), role: 'app_rw' });

const deliver = (s: Story, d: Delivery) =>
  ingestWebhook(s.pool, { adapter: s.provider, tenantId: s.tenantId, raw: d.raw, headers: d.headers, clock: s.clock, role: 'app_rw' });

async function shows(s: Story, legId: string, title: string): Promise<void> {
  const leg = await s.pool.query<{ status: string }>('select status::text from legs where id = $1', [legId]);
  const intent = await s.pool.query<{ status: string }>('select i.status::text from intents i join legs l on l.intent_id = i.id and l.tenant_id = i.tenant_id where l.id = $1', [legId]);
  const outbox = await s.pool.query<{ kind: string; status: string }>('select kind, status::text from outbox where leg_id = $1 order by created_at', [legId]);
  const bal = async (a: keyof WalletAccounts) => withTenant(s.pool, s.tenantId, (tx) => getBalance(tx, s.accounts[a]));
  say(`\n  -- ${title}`);
  say(`     leg: ${leg.rows[0]!.status.padEnd(10)} intent: ${intent.rows[0]!.status.padEnd(10)} outbox: ${outbox.rows.map((o) => `${o.kind}=${o.status}`).join(', ') || '(none)'}`);
  say(`     spendable ${money(await bal('available'))} | on hold ${money(await bal('reserved'))} | with provider ${money(await bal('inFlight'))} | paid out to the bank ${money(-(await bal('cash')))}`);
}

async function showLog(s: Story, legId: string): Promise<void> {
  const { rows } = await s.pool.query<{ from_status: string | null; to_status: string; reason: string | null }>(
    'select from_status::text, to_status::text, reason from leg_status_log where leg_id = $1 order by id',
    [legId],
  );
  say('\n  The leg\'s permanent status log (append-only; the database wrote it):');
  for (const r of rows) say(`     ${(r.from_status ?? '(new)').padEnd(10)} -> ${r.to_status.padEnd(10)} ${r.reason ?? ''}`);
}

async function soundBook(s: Story): Promise<void> {
  const { rows } = await s.pool.query<{ d: string; c: string }>(
    `select coalesce(sum(units) filter (where side = 'debit'), 0)::text d, coalesce(sum(units) filter (where side = 'credit'), 0)::text c from journal_lines where tenant_id = $1`,
    [s.tenantId],
  );
  if (rows[0]!.d !== rows[0]!.c) throw new Error(`book does not balance: ${rows[0]!.d} vs ${rows[0]!.c}`);
  say(`\n  Check: total debits ${money(BigInt(rows[0]!.d))} = total credits ${money(BigInt(rows[0]!.c))}. The book balances.`);
}

function call(s: Story, text: string): void {
  if (s.showCalls) say(`     call: ${text}`);
}

// ------------------------------------------------------------------------------------------------ scenarios

const payoutHappy: Scenario = {
  name: 'payout',
  title: 'A USD 25.00 payout: hold, outbox, provider call, webhook, settled',
  evidence: 'mock',
  evidenceNote: EVIDENCE_NOTE,
  async run(rt) {
    const s = await begin(rt, 10_000n);
    say('A customer has USD 100.00 spendable and asks to pay USD 25.00 out to their bank.');
    const started = await pay(s, 'pay-1', 2_500n);
    call(s, 'startPayout({ requestKey: "pay-1", amount: USD 25.00 })  // one transaction: hold + intent + leg + outbox row');
    say('\n  The request path did NOT call the provider. It wrote down, in one transaction, that the funds are held and that a call is owed.');
    await shows(s, started.leg.id, 'right after the request');
    say('\n  A worker now claims the outbox row (as the restricted `worker` role), marks the leg SUBMITTING, THEN calls the provider.');
    await drain(s);
    call(s, 'runUntilIdle(deps, { role: "worker" })');
    await shows(s, started.leg.id, 'after the worker ran: the provider accepted');
    say('\n  Later the provider tells us, by webhook, that the money arrived. The signature is checked on the raw bytes before anything else.');
    const arrived = await deliver(s, s.provider.emit(started.leg.id, 'SETTLED'));
    call(s, 'ingestWebhook({ raw, headers })  // verify signature -> store in the inbox, deduplicated');
    await drain(s);
    say(`  Webhook outcome: ${JSON.stringify(arrived)}`);
    await shows(s, started.leg.id, 'after the settled webhook');
    await showLog(s, started.leg.id);
    await soundBook(s);
  },
};

const payoutTimeout: Scenario = {
  name: 'payout-timeout',
  title: 'The provider accepts, then the answer is lost: UNKNOWN, a lookup, and no second payment',
  evidence: 'mock',
  evidenceNote: EVIDENCE_NOTE,
  async run(rt) {
    const s = await begin(rt, 10_000n);
    const started = await pay(s, 'pay-timeout', 2_500n);
    s.provider.scriptSubmit(started.leg.id, ['timeout-after-accept']);
    say('The mock is told: accept the request, act on it, then lose the answer on the way back (a timeout after accept).');
    await drain(s);
    await shows(s, started.leg.id, 'after the timeout');
    say('\n  Our code cannot know whether the money moved. It must NOT resend: resending could pay twice. The leg is UNKNOWN.');
    say(`  Submit calls we have made so far: ${s.provider.calls.submits.length}`);
    say('\n  Five seconds later the worker asks the SAME provider "what happened to reference <leg id>?" (a lookup, not a resend).');
    s.provider.emit(started.leg.id, 'SETTLED'); // the provider settled while we were in the dark
    await tick(s, 5_000);
    call(s, 'adapter.lookup({ reference: leg.id })  -> found: settled');
    await shows(s, started.leg.id, 'after the lookup');
    say(`  Submit calls made in total: ${s.provider.calls.submits.length}  (lookups: ${s.provider.calls.lookups.length}). One payment, never two.`);
    await showLog(s, started.leg.id);
    await soundBook(s);
  },
};

const payoutCrash: Scenario = {
  name: 'payout-crash',
  title: 'The worker dies right after the provider accepted: the next worker recovers without resending',
  evidence: 'mock',
  evidenceNote: EVIDENCE_NOTE,
  async run(rt) {
    const s = await begin(rt, 10_000n);
    const started = await pay(s, 'pay-crash', 2_500n);
    say('We simulate `kill -9` at the worst moment: the provider has accepted, our process dies before writing anything down.');
    const crashing: Deps = {
      ...s.deps,
      afterSubmit: () => {
        throw new SimulatedCrash('kill -9 right after the provider answered');
      },
    };
    try {
      await drain(s, crashing);
    } catch (error) {
      say(`  Worker 1 died: ${(error as Error).message}`);
    }
    await shows(s, started.leg.id, 'what the database shows after the crash');
    say('\n  The leg is stuck in SUBMITTING with a lease that will expire. Writing SUBMITTING BEFORE the call is what makes this recoverable:');
    say('  "SUBMITTING and nobody is working on it" means "we may have sent it".');
    s.provider.emit(started.leg.id, 'SETTLED');
    say('\n  Thirty seconds pass (the lease runs out). Worker 2 claims the row, sees SUBMITTING, and treats it as UNKNOWN.');
    await tick(s, 31_000);
    await tick(s, 6_000);
    call(s, 'SUBMITTING -> UNKNOWN (recovery), then adapter.lookup(...)');
    await shows(s, started.leg.id, 'after recovery');
    say(`  Submit calls made: ${s.provider.calls.submits.length}. Worker 2 never resent it.`);
    await showLog(s, started.leg.id);
    await soundBook(s);
  },
};

const payoutException: Scenario = {
  name: 'payout-exception',
  title: 'Lookups that never answer: after 3 tries a human is asked, and the money stays where it is',
  evidence: 'mock',
  evidenceNote: EVIDENCE_NOTE,
  async run(rt) {
    const s = await begin(rt, 10_000n, { maxInconclusiveLookups: 3 });
    const started = await pay(s, 'pay-exception', 2_500n);
    s.provider.scriptSubmit(started.leg.id, ['timeout-before-accept']);
    s.provider.scriptLookup(started.leg.id, ['hide', 'hide', 'hide']);
    say('The request is lost on the way and the provider cannot find it by our reference, three times in a row.');
    await drain(s);
    for (let i = 1; i <= 3; i += 1) {
      await tick(s, 5_000);
      await shows(s, started.leg.id, `after lookup ${i}`);
    }
    say('\n  "Not found" does not prove "never happened" (the provider may be lagging). So we do not resend, and we do not guess.');
    say('  After 3 inconclusive answers the leg is EXCEPTION: a terminal state that exists to put a human in the loop.');
    say('  The funds stay on hold. Nothing was released, refunded or retried.');
    say(`  Submit calls made: ${s.provider.calls.submits.length} (never repeated, even though every lookup came back empty).`);
    await showLog(s, started.leg.id);
    await soundBook(s);
  },
};

const webhookChaos: Scenario = {
  name: 'webhook-chaos',
  title: 'Webhooks delivered twice, out of order, and forged: one state change, one ledger posting',
  evidence: 'mock',
  evidenceNote: EVIDENCE_NOTE,
  async run(rt) {
    const s = await begin(rt, 10_000n);
    const started = await pay(s, 'pay-chaos', 2_500n);
    await drain(s);
    s.clock.advance(10);
    const pending = s.provider.emit(started.leg.id, 'PENDING');
    s.clock.advance(10);
    const settled = s.provider.emit(started.leg.id, 'SETTLED');
    say('The provider sends "pending" then "settled". The network delivers: settled, pending, settled, settled (reversed, with duplicates).');
    for (const d of reversed(duplicated([pending, settled], 2))) {
      const result = await deliver(s, d);
      call(s, `ingestWebhook(event ${d.eventId.slice(0, 8)})  -> ${JSON.stringify(result)}`);
    }
    await drain(s);
    await shows(s, started.leg.id, 'after all deliveries were processed');
    await showLog(s, started.leg.id);
    const postings = await s.pool.query<{ n: string }>(`select count(*)::text n from journal_entries where tenant_id = $1 and idempotency_key like $2`, [s.tenantId, `payout:${started.leg.id}:%`]);
    say(`\n  Ledger postings for this payout: ${postings.rows[0]!.n} (one when the provider accepted, one at settlement). The late "pending" was recognised as older news and ignored; duplicates were dropped.`);
    say('\n  A forged webhook (one byte changed after signing):');
    const forged = await deliver(s, tampered(settled));
    say(`     result: ${JSON.stringify(forged)}`);
    if (forged.accepted) throw new Error('a tampered webhook was accepted');
    say('     Refused at the door, before anything was stored: the signature is checked over the exact bytes received.');
    await soundBook(s);
  },
};

export const orchestrationScenarios: readonly Scenario[] = [payoutHappy, payoutTimeout, payoutCrash, payoutException, webhookChaos];
