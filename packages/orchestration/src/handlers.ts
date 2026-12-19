import { postEntry, type Tx } from '@edge-payments/ledger';
import { ContractError, type CanonicalLegEvent, type LookupResult, type ProviderAdapter, type SubmitResult, type VerifiedEvent } from '@edge-payments/provider-contracts';
import { backoffMs } from './backoff.ts';
import { loadWalletAccounts } from './chart.ts';
import type { Deps } from './config.ts';
import { applyStatus, parseFee, postTopUpFee, type Target } from './effects.ts';
import type { InboxItem } from './inbox.ts';
import { getIntent, syncIntent } from './intents.ts';
import { canTransition, getLeg, recordInconclusiveLookup, type Leg, type LegStatus } from './legs.ts';
import { enqueue, type OutboxItem } from './outbox.ts';
import type { Disposition, Handler, Hooks, Scope, StagedHandler } from './worker.ts';

const done = (note: string): Disposition => ({ kind: 'done', note });
const dead = (note: string): Disposition => ({ kind: 'dead', note });

function adapterFor(deps: Deps, leg: Leg): ProviderAdapter | string {
  const adapter = deps.adapters.get(leg.provider);
  if (!adapter) return `no adapter is configured for provider "${leg.provider}"`;
  const capability = adapter.capability();
  // Invariant 7: the label on a record must match what actually ran. A leg labelled one way must never be carried out by an adapter of another.
  if (capability.evidence !== leg.evidence) return `evidence mismatch: the leg is labelled "${leg.evidence}" but the adapter provides "${capability.evidence}"`;
  if (!capability.legKinds.includes(leg.kind)) return `the adapter for "${leg.provider}" does not carry out ${leg.kind} legs`;
  return adapter;
}

/**
 * Find the one adapter for a provider and check it can carry out this kind of leg. Used before any funds are held, so an unsupported request
 * is refused up front. There is deliberately no fallback: a provider that is down is retried, never replaced (ADR-003).
 */
export function requireAdapter(deps: Deps, provider: string, kind: Leg['kind']): ProviderAdapter {
  const adapter = deps.adapters.get(provider);
  if (!adapter) throw new ContractError('UnsupportedRail', `no adapter is configured for provider "${provider}"`);
  if (!adapter.capability().legKinds.includes(kind)) throw new ContractError('UnsupportedRail', `the adapter for "${provider}" does not carry out ${kind} legs`);
  return adapter;
}

// ================================================================================================ outbox

/** Handles `leg.submit`, `leg.lookup` and `leg.release`. Staged style: no database transaction is open while a provider is being called. */
export function outboxHandler(deps: Deps): StagedHandler<OutboxItem> {
  return async (item, scope) => {
    if (item.kind === 'leg.submit') return handleSubmit(deps, item, scope);
    if (item.kind === 'leg.lookup') return handleLookup(deps, item, scope);
    return handleRelease(deps, item, scope);
  };
}

async function handleSubmit(deps: Deps, item: OutboxItem, scope: Scope): Promise<Disposition> {
  // Step 1, committed BEFORE the call: if we die after the provider has acted, this durable marker is what tells the next worker "may have been sent".
  const prep = await scope.run(async (tx): Promise<{ call: true; leg: Leg; adapter: ProviderAdapter } | { call: false; disposition: Disposition }> => {
    const leg = await getLeg(tx, item.tenantId, item.legId);
    if (!leg) return { call: false, disposition: dead('leg not found') };
    const adapter = adapterFor(deps, leg);
    if (typeof adapter === 'string') return { call: false, disposition: dead(adapter) };
    switch (leg.status) {
      case 'PLANNED': {
        await applyStatus(tx, deps, leg, 'SUBMITTING', { reason: `submit attempt ${item.attempts}` });
        return { call: true, leg: { ...leg, status: 'SUBMITTING' }, adapter };
      }
      case 'SUBMITTING': {
        // An earlier attempt began and never recorded what happened. The provider may or may not have acted: that is UNKNOWN, and we look it up. We do not resend.
        await applyStatus(tx, deps, leg, 'UNKNOWN', { reason: 'a previous attempt did not record its outcome' });
        await enqueue(tx, { tenantId: leg.tenantId, legId: leg.id, kind: 'leg.lookup', availableAt: deps.clock.now() });
        return { call: false, disposition: done('earlier attempt left no outcome: now UNKNOWN, lookup queued') };
      }
      case 'UNKNOWN': {
        await enqueue(tx, { tenantId: leg.tenantId, legId: leg.id, kind: 'leg.lookup', availableAt: deps.clock.now() });
        return { call: false, disposition: done('leg is UNKNOWN: lookup queued instead of resubmitting') };
      }
      default:
        return { call: false, disposition: done(`nothing to submit: leg is already ${leg.status}`) };
    }
  });
  if (!prep.call) return prep.disposition;
  const { leg, adapter } = prep;

  // Step 2: call the provider with NO transaction open. The adapter never throws on ambiguity; if it does anyway we treat that as ambiguity too.
  let result: SubmitResult;
  try {
    result = await adapter.submit({ reference: leg.id, idempotencyKey: leg.id, kind: leg.kind, amount: leg.amount });
  } catch (error) {
    result = { outcome: 'unknown', reason: `adapter threw: ${(error as Error).message}`.slice(0, 200) };
  }
  await deps.afterSubmit?.({ legId: leg.id, result });

  // Step 3: write down what happened.
  return scope.run(async (tx) => {
    const current = await getLeg(tx, item.tenantId, item.legId);
    if (!current || current.status !== 'SUBMITTING') return done(`outcome not recorded: leg is ${current?.status ?? 'missing'}`);
    if (result.outcome === 'accepted') {
      await applyStatus(tx, deps, current, result.status, { reason: 'accepted by the provider', providerRef: result.providerRef });
      return done(`accepted: ${result.status}`);
    }
    if (result.outcome === 'rejected') {
      if (result.safeToRetry) {
        // The provider proved it did nothing, so trying again is safe. Back to PLANNED; the same row is retried later with a growing delay.
        await applyStatus(tx, deps, current, 'PLANNED', { reason: `provider did not receive it (${result.reason}); will retry` });
        return { kind: 'retry', delayMs: backoffMs(item.attempts, deps.config.submitBackoff), note: `provider unavailable: ${result.reason}` };
      }
      await applyStatus(tx, deps, current, 'FAILED', { reason: `rejected by the provider: ${result.reason}` });
      return done('rejected: leg FAILED, funds returned');
    }
    // unknown
    await applyStatus(tx, deps, current, 'UNKNOWN', { reason: result.reason });
    await enqueue(tx, { tenantId: current.tenantId, legId: current.id, kind: 'leg.lookup', availableAt: new Date(deps.clock.now().getTime() + deps.config.lookupDelayMs) });
    return done('outcome unknown: lookup queued');
  });
}

async function handleLookup(deps: Deps, item: OutboxItem, scope: Scope): Promise<Disposition> {
  const prep = await scope.run(async (tx): Promise<{ leg: Leg; adapter: ProviderAdapter } | Disposition> => {
    const leg = await getLeg(tx, item.tenantId, item.legId);
    if (!leg) return dead('leg not found');
    if (leg.status !== 'UNKNOWN') return done(`nothing to look up: leg is ${leg.status}`);
    const adapter = adapterFor(deps, leg);
    if (typeof adapter === 'string') return dead(adapter);
    return { leg, adapter };
  });
  if ('kind' in prep) return prep;

  // Ask the SAME provider the leg was sent to, by our reference. Never another provider.
  let found: LookupResult;
  try {
    found = await prep.adapter.lookup({ reference: prep.leg.id, ...(prep.leg.providerRef !== null ? { providerRef: prep.leg.providerRef } : {}) });
  } catch (error) {
    found = { state: 'unavailable', reason: `adapter threw: ${(error as Error).message}`.slice(0, 200) };
  }

  return scope.run(async (tx) => {
    const leg = await getLeg(tx, item.tenantId, item.legId);
    if (!leg || leg.status !== 'UNKNOWN') return done(`resolved elsewhere: leg is ${leg?.status ?? 'missing'}`);
    if (found.state === 'found') {
      const outcome = await moveToReported(tx, deps, leg, found.status, { providerRef: found.providerRef, reason: `lookup resolved the unknown outcome: provider reports ${found.status}` });
      return done(`lookup resolved: ${outcome}`);
    }
    // Not found and unavailable both prove nothing: the payment may exist but not be visible yet. Count it; never conclude "it failed".
    const count = await recordInconclusiveLookup(tx, leg.tenantId, leg.id);
    if (count >= deps.config.maxInconclusiveLookups) {
      await applyStatus(tx, deps, leg, 'EXCEPTION', { reason: `${count} lookups could not tell us what happened; a human must decide (funds are untouched, nothing was resubmitted)` });
      return done(`${count} inconclusive lookups: leg is EXCEPTION`);
    }
    return { kind: 'retry', delayMs: deps.config.lookupDelayMs, note: `inconclusive lookup ${count} of ${deps.config.maxInconclusiveLookups}` };
  });
}

async function handleRelease(deps: Deps, item: OutboxItem, scope: Scope): Promise<Disposition> {
  return scope.run(async (tx) => {
    const leg = await getLeg(tx, item.tenantId, item.legId);
    if (!leg) return dead('leg not found');
    // Only a leg that is still SETTLED releases its funds: a leg that was returned or went to EXCEPTION in the meantime must not.
    if (leg.status !== 'SETTLED') return done(`not releasing: leg is ${leg.status}`);
    if (leg.intentId === null) return dead('leg has no intent');
    const intent = await getIntent(tx, leg.tenantId, leg.intentId);
    if (!intent) return dead('intent not found');
    const a = await loadWalletAccounts(tx, leg.tenantId, intent.wallet, intent.provider, leg.amount.asset);
    await postEntry(tx, {
      tenantId: leg.tenantId,
      idempotencyKey: `topup:${leg.id}:release`,
      reference: 'release window passed',
      evidence: leg.evidence,
      lines: [
        { account: a.pending, side: 'debit', amount: leg.amount },
        { account: a.available, side: 'credit', amount: leg.amount },
      ],
    });
    return done('pending funds released to available');
  });
}

/** When an outbox row is given up on, move the leg to the state that keeps the books honest. Runs in the same transaction as the give-up. */
export function outboxHooks(deps: Deps): Hooks<OutboxItem> {
  return {
    onDead: async (tx, item, note) => {
      const leg = await getLeg(tx, item.tenantId, item.legId);
      if (!leg) return;
      if (item.kind === 'leg.submit') {
        if (leg.status === 'PLANNED') {
          // We never managed to send it, and the provider never received it: cancel, and return the funds.
          await applyStatus(tx, deps, leg, 'CANCELED', { reason: `gave up before sending: ${note}` });
        } else if (leg.status === 'SUBMITTING') {
          await applyStatus(tx, deps, leg, 'UNKNOWN', { reason: `gave up while sending: ${note}` });
          await enqueue(tx, { tenantId: leg.tenantId, legId: leg.id, kind: 'leg.lookup', availableAt: deps.clock.now() });
        }
      } else if (item.kind === 'leg.lookup' && leg.status === 'UNKNOWN') {
        await applyStatus(tx, deps, leg, 'EXCEPTION', { reason: `lookups kept failing: ${note}` });
      }
      // A dead leg.release changes no leg: the DEAD row itself is the signal that pending funds were not released.
    },
  };
}

// ================================================================================================= inbox

const RANK: Record<LegStatus, number> = {
  PLANNED: 0, SUBMITTING: 1, UNKNOWN: 1, SUBMITTED: 2, PENDING: 3, SETTLED: 4, RETURNED: 5, FAILED: 6, CANCELED: 6, EXCEPTION: 6,
};
const TERMINAL: readonly LegStatus[] = ['FAILED', 'CANCELED', 'RETURNED', 'EXCEPTION'];

/**
 * Move a leg to what a provider reported. Returns a short description of what happened.
 * A reported return is not handled yet (the books for it are not built), so it becomes EXCEPTION for a human rather than an unrecorded change.
 */
async function moveToReported(tx: Tx, deps: Deps, leg: Leg, reported: CanonicalLegEvent['status'], ctx: { providerRef: string; reason: string; fee?: bigint }): Promise<string> {
  let target: Target = reported;
  let reason = ctx.reason;
  if (reported === 'RETURNED') {
    target = 'EXCEPTION';
    reason = `the provider reported a return; return handling is not built yet, so a human must decide. ${ctx.reason}`;
  }
  if (!canTransition(leg.status, target)) {
    // For example the provider reports CANCELED for an UNKNOWN leg. Never guess: hand it to a human if that is allowed.
    if (!canTransition(leg.status, 'EXCEPTION')) throw new Error(`the provider reported ${reported} but the leg is ${leg.status}`);
    target = 'EXCEPTION';
    reason = `the provider reported ${reported}, which is not a legal move from ${leg.status}`;
  }
  await applyStatus(tx, deps, leg, target, { reason, providerRef: ctx.providerRef, ...(ctx.fee !== undefined ? { fee: ctx.fee } : {}) });
  return target;
}

type EventOutcome = { kind: 'applied' | 'stale'; note: string } | { kind: 'park'; note: string } | { kind: 'dead'; note: string };

async function findLeg(tx: Tx, tenantId: string, provider: string, event: CanonicalLegEvent): Promise<Leg | undefined> {
  if (event.reference !== undefined && /^[0-9a-f-]{36}$/.test(event.reference)) {
    const leg = await getLeg(tx, tenantId, event.reference);
    if (leg && leg.provider === provider) return leg;
  }
  const { rows } = await tx.query<{ id: string }>('select id from legs where tenant_id = $1 and provider = $2 and provider_ref = $3', [tenantId, provider, event.providerRef]);
  return rows[0] ? getLeg(tx, tenantId, rows[0].id) : undefined;
}

async function applyEvent(tx: Tx, deps: Deps, item: InboxItem, event: CanonicalLegEvent): Promise<EventOutcome> {
  const leg = await findLeg(tx, item.tenantId, item.provider, event);
  if (!leg) return { kind: 'park', note: 'no leg matches this event yet' };

  // The leg has not recorded what its submit attempt did. The event raced ahead of our own bookkeeping: wait until the gap fills.
  if (leg.status === 'PLANNED' || leg.status === 'SUBMITTING') return { kind: 'park', note: `leg is still ${leg.status}; waiting for its submit outcome` };

  const fee = parseFee(event.fee);
  const intent = leg.intentId === null ? undefined : await getIntent(tx, leg.tenantId, leg.intentId);

  if (leg.status === event.status || (event.status === 'RETURNED' && leg.status === 'EXCEPTION')) {
    // The same fact under a new event id. The one thing that can still be new is a top-up's fee, which providers report separately.
    if (leg.status === 'SETTLED' && fee !== undefined && intent?.kind === 'card_top_up') await postTopUpFee(tx, leg, intent, fee);
    return { kind: 'stale', note: `already ${leg.status}` };
  }
  if (TERMINAL.includes(leg.status)) {
    return { kind: 'dead', note: `the provider reported ${event.status} but the leg is already ${leg.status}; a human must reconcile` };
  }
  if (event.status !== 'RETURNED' && RANK[event.status] < RANK[leg.status]) {
    // A late "pending" after "settled": an older fact that arrived out of order. The leg already knows better; ignore it.
    return { kind: 'stale', note: `${event.status} arrived after ${leg.status}; ignored as out of order` };
  }
  const outcome = await moveToReported(tx, deps, leg, event.status, { providerRef: event.providerRef, reason: `provider event ${event.eventId}: ${event.status}`, ...(fee !== undefined ? { fee } : {}) });
  return { kind: 'applied', note: `${leg.status} -> ${outcome}` };
}

/**
 * Handles one stored provider event, in a single transaction together with completing the inbox row: the leg change, the ledger postings and
 * the "done" mark commit together or not at all, so a crash cannot apply an event without recording it, or record it without applying it.
 */
export function inboxHandler(deps: Deps): Handler<InboxItem> {
  return async (tx, item): Promise<Disposition> => {
    const adapter = deps.adapters.get(item.provider);
    if (!adapter) return dead(`no adapter is configured for provider "${item.provider}"`);
    const verified: VerifiedEvent = { provider: item.provider, account: item.providerAccount, eventId: item.eventId, body: item.payload };
    const events = adapter.mapEvent(verified);
    if (events.length === 0) return done('ignored: no canonical event in this payload');
    const notes: string[] = [];
    for (const event of events) {
      const outcome = await applyEvent(tx, deps, item, event);
      if (outcome.kind === 'park') return { kind: 'retry', delayMs: deps.config.parkDelayMs, note: outcome.note };
      if (outcome.kind === 'dead') return dead(outcome.note);
      notes.push(outcome.note);
    }
    return done(notes.join('; '));
  };
}

export { syncIntent };
