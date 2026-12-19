import { defaultAssetRegistry, formatDecimal, makeAmount, USD } from '../../packages/domain/src/index.ts';
import {
  createAccount,
  createTenant,
  getBalance,
  postEntry,
  reserveFunds,
  verifyBalances,
  withTenant,
  type Account,
  type AccountKind,
  type Line,
  type Pool,
  type Tx,
} from '../../packages/ledger/src/index.ts';
import { orchestrationScenarios } from './orchestration.ts';

export interface Runtime {
  readonly pool: Pool;
  readonly showCalls: boolean;
}

export interface Scenario {
  readonly name: string;
  readonly title: string;
  readonly evidence: 'mock' | 'simulated' | 'sandbox' | 'testnet';
  readonly evidenceNote: string;
  run(rt: Runtime): Promise<void>;
}

// ---------------------------------------------------------------------------------------------- printing

const say = (text = '') => console.log(text);
const usd = (cents: bigint) => makeAmount(USD, cents);
const money = (cents: bigint) => `${cents < 0n ? '-' : ''}USD ${formatDecimal(usd(cents < 0n ? -cents : cents), defaultAssetRegistry)}`;
const json = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const short = (id: string) => id.slice(0, 8);

interface Spec {
  readonly key: string;
  readonly code: string;
  readonly plain: string;
  readonly kind: AccountKind;
  readonly nonNegative?: boolean;
  readonly reservedPool?: boolean;
}

interface Tenant {
  readonly id: string;
  readonly acct: Record<string, Account>;
  readonly plain: Record<string, string>;
}

async function newTenant(rt: Runtime, name: string, specs: readonly Spec[]): Promise<Tenant> {
  const client = await rt.pool.connect();
  let id: string;
  try {
    id = await createTenant(client, name);
  } finally {
    client.release();
  }
  const acct: Record<string, Account> = {};
  const plain: Record<string, string> = {};
  await withTenant(rt.pool, id, async (tx) => {
    for (const s of specs) {
      acct[s.key] = await createAccount(tx, {
        tenantId: id,
        code: s.code,
        asset: USD,
        kind: s.kind,
        ...(s.nonNegative !== undefined ? { nonNegative: s.nonNegative } : {}),
        ...(s.reservedPool !== undefined ? { reservedPool: s.reservedPool } : {}),
      });
      plain[s.code] = s.plain;
    }
  });
  return { id, acct, plain };
}

function lineText(line: Line): string {
  const side = line.side === 'debit' ? 'Debit ' : 'Credit';
  return `    ${side}  ${line.account.code.padEnd(40)} ${money(line.amount.units)}`;
}

async function printBalances(rt: Runtime, t: Tenant): Promise<void> {
  say('  Balances now:');
  await withTenant(rt.pool, t.id, async (tx) => {
    for (const account of Object.values(t.acct)) {
      const balance = await getBalance(tx, account);
      say(`    ${(t.plain[account.code] ?? account.code).padEnd(34)} ${money(balance).padStart(14)}`);
    }
  });
}

async function printChecks(rt: Runtime, t: Tenant): Promise<void> {
  const mismatches = await withTenant(rt.pool, t.id, (tx) => verifyBalances(tx, t.id));
  const { rows } = await rt.pool.query<{ debits: string; credits: string }>(
    `select coalesce(sum(units) filter (where side = 'debit'), 0)::text debits,
            coalesce(sum(units) filter (where side = 'credit'), 0)::text credits
       from journal_lines where tenant_id = $1`,
    [t.id],
  );
  const { debits, credits } = rows[0]!;
  say('  Checks:');
  say(`    Total debits ${money(BigInt(debits))} = total credits ${money(BigInt(credits))}: ${debits === credits ? 'yes' : 'NO'}`);
  say(`    Stored balances equal the sum of the entries: ${mismatches.length === 0 ? 'yes' : `NO (${mismatches.length} mismatched accounts)`}`);
  if (debits !== credits || mismatches.length) throw new Error('a ledger check failed');
}

/** Turn a database refusal into plain words. The raw database message is always shown as well. */
function explain(message: string): string {
  const unbalanced = /unbalanced for asset \S+: debits (\d+) <> credits (\d+)/.exec(message);
  if (unbalanced) return `The debits (${money(BigInt(unbalanced[1]!))}) and credits (${money(BigInt(unbalanced[2]!))}) don't match, so this entry is not allowed to exist.`;
  if (/at least two/.test(message)) return 'An entry needs at least two lines: money always comes from somewhere and goes somewhere.';
  if (/check constraint/.test(message)) return 'That would take a wallet below zero, and a wallet balance is never allowed to be negative.';
  if (/different request/.test(message)) return 'That idempotency key was already used for a different request. The database will not guess which one you meant.';
  return 'The database refused it.';
}

/** Run a ledger call, show it (in --calls mode), and return what came back. */
async function call<T>(rt: Runtime, name: string, input: unknown, purpose: string, fn: () => Promise<T>): Promise<T> {
  const result = await fn();
  if (rt.showCalls) {
    say(`    call:      ${name}(${json(input)})`);
    say(`    returned:  ${json(result)}`);
    say(`    purpose:   ${purpose}`);
  }
  return result;
}

/** Run a ledger call that is expected to be refused, and show the refusal. Fails the walkthrough if it succeeds. */
async function expectRefusal(rt: Runtime, name: string, input: unknown, purpose: string, fn: () => Promise<unknown>): Promise<void> {
  if (rt.showCalls) {
    say(`    call:      ${name}(${json(input)})`);
    say(`    purpose:   ${purpose}`);
  }
  try {
    await fn();
  } catch (error) {
    const message = (error as Error).message;
    say(`    REFUSED:   ${explain(message)}`);
    say(`    database:  ${message}`);
    return;
  }
  throw new Error(`${name} was expected to be refused but succeeded`);
}

const compact = (lines: readonly Line[]) => lines.map((l) => ({ account: l.account.code, side: l.side, amount: money(l.amount.units) }));
const POST_PURPOSE = 'the only way to write the ledger. The database refuses an unbalanced entry, a reused key with a different request, and a wallet below zero.';

async function post(rt: Runtime, t: Tenant, key: string, reference: string, debit: Account, credit: Account, cents: bigint) {
  const lines: Line[] = [
    { account: debit, side: 'debit', amount: usd(cents) },
    { account: credit, side: 'credit', amount: usd(cents) },
  ];
  for (const l of lines) say(lineText(l));
  return call(rt, 'postEntry', { idempotencyKey: key, evidence: 'mock', lines: compact(lines) }, POST_PURPOSE, () =>
    withTenant(rt.pool, t.id, (tx) => postEntry(tx, { tenantId: t.id, idempotencyKey: key, reference, evidence: 'mock', lines })),
  );
}

const WALLET: readonly Spec[] = [
  { key: 'receivable', code: 'assets:provider_receivable:stripe', plain: 'Stripe owes us', kind: 'asset' },
  { key: 'cash', code: 'assets:cash_bank', plain: 'Cash in our bank', kind: 'asset' },
  { key: 'pending', code: 'liabilities:wallet:pending', plain: 'We owe customer (pending)', kind: 'liability', nonNegative: true },
  { key: 'available', code: 'liabilities:wallet:available', plain: 'We owe customer (spendable)', kind: 'liability', nonNegative: true },
  { key: 'reserved', code: 'liabilities:wallet:reserved', plain: 'We owe customer (on hold)', kind: 'liability', reservedPool: true },
  { key: 'inflight', code: 'liabilities:payout_in_flight', plain: 'Payouts in flight', kind: 'liability' },
  { key: 'fees', code: 'expenses:processing_fees:stripe', plain: 'Processing fees (our cost)', kind: 'expense' },
];

// ---------------------------------------------------------------------------------------------- scenarios

const cardTopUp: Scenario = {
  name: 'card-top-up',
  title: 'A customer adds USD 100.00 by card (platform bears the fee)',
  evidence: 'mock',
  evidenceNote: 'the provider is simulated: a function call stands in for the Stripe webhook; nothing external is called',
  async run(rt) {
    const t = await newTenant(rt, 'walkthrough-card-top-up', WALLET);
    const a = t.acct;
    const steps: { title: string; who: string; key: string; debit: string; credit: string; cents: bigint }[] = [
      { title: 'The payment succeeds at the processor', who: 'Stripe holds USD 100.00 for us. We owe the customer USD 100.00, but it is pending: they cannot spend it yet, because a card payment can still be disputed.', key: 'topup-1', debit: 'receivable', credit: 'pending', cents: 10000n },
      { title: 'The processor’s fee becomes known (USD 3.20, an illustrative number)', who: 'The fee is our cost. Stripe now owes us USD 96.80, not USD 100.00.', key: 'topup-1-fee', debit: 'fees', credit: 'receivable', cents: 320n },
      { title: 'The risk window passes (our policy)', who: 'Still at Stripe, but now the customer can spend USD 100.00.', key: 'topup-2-release', debit: 'pending', credit: 'available', cents: 10000n },
      { title: 'The processor pays out to our bank (net of the fee)', who: 'USD 96.80 is now cash in our bank. Stripe owes us nothing. The customer is owed 100.00, we hold 96.80, and 3.20 is a recorded cost.', key: 'topup-3-payout', debit: 'cash', credit: 'receivable', cents: 9680n },
    ];
    let n = 0;
    for (const s of steps) {
      n += 1;
      say(`\nStep ${n}: ${s.title}`);
      say(`  Where the money is: ${s.who}`);
      const result = await post(rt, t, s.key, s.title, a[s.debit]!, a[s.credit]!, s.cents);
      say(`  Recorded as entry ${short(result.entryId)}${result.replayed ? ' (a replay: nothing new was written)' : ''}.`);
      await printBalances(rt, t);
    }
    say();
    await printChecks(rt, t);
  },
};

const unbalanced: Scenario = {
  name: 'unbalanced-entry',
  title: 'Fails on purpose: an entry whose debits and credits do not match',
  evidence: 'mock',
  evidenceNote: 'a direct call to the ledger; no provider involved',
  async run(rt) {
    const t = await newTenant(rt, 'walkthrough-unbalanced', WALLET);
    const lines: Line[] = [
      { account: t.acct['receivable']!, side: 'debit', amount: usd(10000n) },
      { account: t.acct['pending']!, side: 'credit', amount: usd(9999n) },
    ];
    say('\nTrying to record USD 100.00 coming in but only USD 99.99 owed to the customer (one cent missing):');
    for (const l of lines) say(lineText(l));
    await expectRefusal(rt, 'postEntry', { idempotencyKey: 'bad-1', lines: compact(lines) }, POST_PURPOSE, () =>
      withTenant(rt.pool, t.id, (tx) => postEntry(tx, { tenantId: t.id, idempotencyKey: 'bad-1', reference: 'unbalanced', evidence: 'mock', lines })),
    );
    const { rows } = await rt.pool.query<{ n: string }>('select count(*) n from journal_entries where tenant_id = $1', [t.id]);
    say(`\n  Entries written: ${rows[0]!.n}. The whole attempt was rolled back; the ledger is unchanged.`);
  },
};

const duplicateWebhook: Scenario = {
  name: 'duplicate-webhook',
  title: 'Fails on purpose: the same provider event delivered twice',
  evidence: 'mock',
  evidenceNote: 'we replay the same event ourselves; real Stripe replays come with the Stripe adapter',
  async run(rt) {
    const t = await newTenant(rt, 'walkthrough-duplicate', WALLET);
    say('\nDelivery 1 of event evt_demo_1 (the idempotency key is derived from the provider’s event id):');
    const first = await post(rt, t, 'stripe:evt_demo_1', 'payment succeeded', t.acct['receivable']!, t.acct['pending']!, 10000n);
    say(`  Recorded as entry ${short(first.entryId)}, replayed: ${first.replayed}.`);
    say('\nDelivery 2 of the same event (providers retry, so this is normal):');
    const second = await post(rt, t, 'stripe:evt_demo_1', 'payment succeeded', t.acct['receivable']!, t.acct['pending']!, 10000n);
    say(`  Returned entry ${short(second.entryId)}, replayed: ${second.replayed}. Nothing new was written, so the customer is not credited twice.`);
    await printBalances(rt, t);
    say('\nDelivery 3: the same event id, but with a different amount (a bug or an attack):');
    const lines: Line[] = [
      { account: t.acct['receivable']!, side: 'debit', amount: usd(99999n) },
      { account: t.acct['pending']!, side: 'credit', amount: usd(99999n) },
    ];
    for (const l of lines) say(lineText(l));
    await expectRefusal(rt, 'postEntry', { idempotencyKey: 'stripe:evt_demo_1', lines: compact(lines) }, POST_PURPOSE, () =>
      withTenant(rt.pool, t.id, (tx) => postEntry(tx, { tenantId: t.id, idempotencyKey: 'stripe:evt_demo_1', reference: 'payment succeeded', evidence: 'mock', lines })),
    );
    say();
    await printChecks(rt, t);
  },
};

const overdraw: Scenario = {
  name: 'overdraw',
  title: 'Fails on purpose: spending more than the wallet holds',
  evidence: 'mock',
  evidenceNote: 'a direct call to the ledger; no provider involved',
  async run(rt) {
    const t = await newTenant(rt, 'walkthrough-overdraw', WALLET);
    say('\nThe customer has USD 50.00 spendable.');
    await post(rt, t, 'fund-50', 'funding', t.acct['receivable']!, t.acct['available']!, 5000n);
    say('\nThey try to send USD 60.00 out (money leaves their wallet into a payout):');
    const lines: Line[] = [
      { account: t.acct['available']!, side: 'debit', amount: usd(6000n) },
      { account: t.acct['inflight']!, side: 'credit', amount: usd(6000n) },
    ];
    for (const l of lines) say(lineText(l));
    await expectRefusal(rt, 'postEntry', { idempotencyKey: 'spend-60', lines: compact(lines) }, POST_PURPOSE, () =>
      withTenant(rt.pool, t.id, (tx) => postEntry(tx, { tenantId: t.id, idempotencyKey: 'spend-60', reference: 'payout', evidence: 'mock', lines })),
    );
    say();
    await printBalances(rt, t);
  },
};

const concurrentReserves: Scenario = {
  name: 'concurrent-reserves',
  title: 'Fails on purpose: 20 simultaneous holds against money that covers 5',
  evidence: 'mock',
  evidenceNote: 'twenty real database transactions racing each other; no provider involved',
  async run(rt) {
    const t = await newTenant(rt, 'walkthrough-concurrent', WALLET);
    say('\nThe customer has USD 50.00 spendable. Twenty payments each try to hold USD 10.00 at the same moment.');
    await post(rt, t, 'fund-50', 'funding', t.acct['receivable']!, t.acct['available']!, 5000n);
    say('\nStarting 20 holds at once...');
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        withTenant(rt.pool, t.id, (tx) =>
          reserveFunds(tx, { tenantId: t.id, idempotencyKey: `hold-${i}`, available: t.acct['available']!, reserved: t.acct['reserved']!, amount: usd(1000n), evidence: 'mock' }),
        ),
      ),
    );
    const ok = attempts.filter((a) => a.status === 'fulfilled').length;
    const refused = attempts.filter((a): a is PromiseRejectedResult => a.status === 'rejected');
    say(`  Succeeded: ${ok}   Refused: ${refused.length}`);
    if (rt.showCalls) {
      say(`    call:      reserveFunds({ available: "${t.acct['available']!.code}", amount: "${money(1000n)}" }) x 20, in parallel`);
      say('    purpose:   moves money from spendable to on-hold. Each hold locks the balance row, so the holds queue up and the database re-checks the balance for each one.');
    }
    if (refused[0]) say(`  Why the others were refused: ${explain((refused[0].reason as Error).message)}`);
    say('  Exactly 5 holds fit in USD 50.00. The database decided this, not the application: no timing can let a sixth through.');
    say();
    await printBalances(rt, t);
    say();
    await printChecks(rt, t);
    if (ok !== 5) throw new Error(`expected exactly 5 successful holds, got ${ok}`);
  },
};


/** Run `fn` inside one transaction as a restricted database role (never a superuser), optionally declaring a tenant. Always rolls back. */
async function asRestrictedRole<T>(rt: Runtime, role: string, tenantId: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await rt.pool.connect();
  try {
    await tx.query('begin');
    await tx.query(`set local role ${role}`);
    if (tenantId !== null) await tx.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    return await fn(tx);
  } finally {
    await tx.query('rollback').catch(() => undefined);
    tx.release();
  }
}

const tenantIsolation: Scenario = {
  name: 'tenant-isolation',
  title: 'Two customers of the platform, one database: what the app role can and cannot see',
  evidence: 'mock',
  evidenceNote: 'direct database calls as the restricted app_rw role, the role the application runs as; no provider involved',
  async run(rt) {
    const a = await newTenant(rt, 'walkthrough-tenant-a', WALLET);
    const b = await newTenant(rt, 'walkthrough-tenant-b', WALLET);
    await post(rt, a, 'fund-a', 'funding', a.acct['receivable']!, a.acct['available']!, 7000n);
    await post(rt, b, 'fund-b', 'funding', b.acct['receivable']!, b.acct['available']!, 1234n);
    say('\nTwo tenants (two businesses using the platform) each have money in the same tables. Tenant A has USD 70.00 and tenant B has USD 12.34.');
    say('From here on every query runs as the restricted role "app_rw", not as the database owner. The owner and superusers ignore row-level security, so the application never uses them.');

    say('\nStep 1: acting for tenant A, count the ledger lines in the database.');
    const own = await asRestrictedRole(rt, 'app_rw', a.id, async (tx) => {
      const { rows } = await tx.query<{ mine: string; others: string }>(
        'select count(*) filter (where tenant_id = $1)::text mine, count(*) filter (where tenant_id <> $1)::text others from journal_lines',
        [a.id],
      );
      return rows[0]!;
    });
    say(`  Lines of tenant A visible: ${own.mine}. Lines of other tenants visible: ${own.others}.`);
    if (rt.showCalls) {
      say('    call:      select count(*) ... from journal_lines    (role app_rw, app.tenant_id = tenant A)');
      say('    purpose:   a row-level security policy adds "and tenant_id = the declared tenant" to every query automatically. Application code cannot forget the filter.');
    }
    if (own.others !== '0' || own.mine === '0') throw new Error('tenant isolation walkthrough: unexpected visibility');

    say('\nStep 2: still tenant A, try to read tenant B’s balance directly by its account id.');
    const peek = await asRestrictedRole(rt, 'app_rw', a.id, (tx) =>
      tx.query('select balance from account_balances where account_id = $1', [b.acct['available']!.id]),
    );
    say(`  Rows returned: ${peek.rowCount}. The row exists, but to tenant A it is as if it does not.`);
    if (peek.rowCount !== 0) throw new Error('tenant A could read tenant B');

    say('\nStep 3: forget to declare a tenant at all (a bug in some code path).');
    const blind = await asRestrictedRole(rt, 'app_rw', null, async (tx) => {
      const { rows } = await tx.query<{ n: string }>('select count(*)::text n from journal_lines');
      return rows[0]!.n;
    });
    say(`  Lines visible: ${blind}. No declared tenant means no rows, not "all rows" (it fails closed).`);
    if (blind !== '0') throw new Error('rows were visible with no tenant declared');

    say('\nStep 4: as tenant A, try to change a balance directly instead of posting an entry.');
    const direct = await asRestrictedRole(rt, 'app_rw', a.id, async (tx) => {
      try {
        await tx.query('update account_balances set balance = 999999999');
        return 'it worked';
      } catch (error) {
        return (error as Error).message;
      }
    });
    say(`  REFUSED:   The application role has no permission to write balances directly; the only door is the posting function.`);
    say(`  database:  ${direct}`);
    if (!/permission denied/.test(direct)) throw new Error('a direct balance update was not refused');

    say('\nStep 5: as tenant A, try to post an entry for tenant B.');
    const forged = await asRestrictedRole(rt, 'app_rw', a.id, async (tx) => {
      try {
        await tx.query(`select * from post_entry($1, 'forged', 'x', 'mock', $2::jsonb)`, [
          b.id,
          JSON.stringify([
            { account_id: b.acct['receivable']!.id, side: 'debit', units: '1' },
            { account_id: b.acct['available']!.id, side: 'credit', units: '1' },
          ]),
        ]);
        return 'it worked';
      } catch (error) {
        return (error as Error).message;
      }
    });
    say(`  REFUSED:   A transaction acts for one tenant only.`);
    say(`  database:  ${forged}`);
    if (!/tenant mismatch/.test(forged)) throw new Error('a cross-tenant post was not refused');

    say();
    await printChecks(rt, a);
    await printChecks(rt, b);
  },
};

export const scenarios: readonly Scenario[] = [cardTopUp, unbalanced, duplicateWebhook, overdraw, concurrentReserves, tenantIsolation, ...orchestrationScenarios];
