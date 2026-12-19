import { assetKey, makeAmount, parseUnits, type Amount, type AssetId } from '@edge-payments/domain';
import type { Evidence, Tx } from '@edge-payments/ledger';

export const LEG_KINDS = [
  'card_collection',
  'bank_pull',
  'fx_conversion',
  'onramp',
  'chain_transfer',
  'offramp',
  'local_payout',
  'simulated_handoff',
] as const;
export type LegKind = (typeof LEG_KINDS)[number];

export const LEG_STATUSES = ['PLANNED', 'SUBMITTING', 'SUBMITTED', 'PENDING', 'SETTLED', 'FAILED', 'RETURNED', 'CANCELED', 'UNKNOWN', 'EXCEPTION'] as const;
export type LegStatus = (typeof LEG_STATUSES)[number];

/**
 * The legal moves of a leg. The database enforces the same table (migration 003, leg_transitions); a test pins the two together,
 * so this copy is for deciding what to do next, not for trusting.
 */
export const LEGAL_LEG_TRANSITIONS: Readonly<Record<LegStatus, readonly LegStatus[]>> = {
  PLANNED: ['SUBMITTING', 'CANCELED'],
  SUBMITTING: ['SUBMITTED', 'PENDING', 'FAILED', 'PLANNED', 'UNKNOWN'],
  SUBMITTED: ['PENDING', 'SETTLED', 'FAILED', 'RETURNED', 'EXCEPTION'],
  PENDING: ['SETTLED', 'FAILED', 'RETURNED', 'CANCELED', 'EXCEPTION'],
  SETTLED: ['RETURNED', 'EXCEPTION'],
  UNKNOWN: ['SUBMITTED', 'PENDING', 'SETTLED', 'FAILED', 'RETURNED', 'EXCEPTION'],
  FAILED: [],
  RETURNED: [],
  CANCELED: [],
  EXCEPTION: [],
};

export function canTransition(from: LegStatus, to: LegStatus): boolean {
  return LEGAL_LEG_TRANSITIONS[from].includes(to);
}

export function isTerminal(status: LegStatus): boolean {
  return LEGAL_LEG_TRANSITIONS[status].length === 0;
}

export interface Leg {
  readonly id: string;
  readonly tenantId: string;
  readonly intentId: string | null;
  readonly requestKey: string;
  readonly kind: LegKind;
  readonly provider: string;
  readonly evidence: Evidence;
  readonly amount: Amount;
  readonly providerRef: string | null;
  readonly status: LegStatus;
  readonly statusReason: string | null;
  readonly inconclusiveLookups: number;
}

interface LegRow {
  id: string;
  tenant_id: string;
  intent_id: string | null;
  request_key: string;
  kind: LegKind;
  provider: string;
  evidence: Evidence;
  asset: AssetId;
  units: string;
  provider_ref: string | null;
  status: LegStatus;
  status_reason: string | null;
  inconclusive_lookups: number;
}

const COLUMNS = `id, tenant_id, intent_id, request_key, kind, provider, evidence, asset, units::text as units, provider_ref, status, status_reason, inconclusive_lookups`;

function toLeg(row: LegRow): Leg {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    intentId: row.intent_id,
    requestKey: row.request_key,
    kind: row.kind,
    provider: row.provider,
    evidence: row.evidence,
    amount: makeAmount(row.asset, parseUnits(row.units)),
    providerRef: row.provider_ref,
    status: row.status,
    statusReason: row.status_reason,
    inconclusiveLookups: row.inconclusive_lookups,
  };
}

export interface NewLeg {
  readonly tenantId: string;
  /** Makes creation idempotent: the same key with the same request returns the original leg; with a different request it is an error. */
  readonly requestKey: string;
  readonly kind: LegKind;
  readonly provider: string;
  readonly evidence: Evidence;
  readonly amount: Amount;
  readonly intentId?: string;
}

/** Create a leg in PLANNED. Run it in the same transaction that holds the funds and enqueues the outbox row. */
export async function createLeg(tx: Tx, input: NewLeg): Promise<{ leg: Leg; replayed: boolean }> {
  const { rows } = await tx.query<LegRow>(
    `insert into legs (tenant_id, intent_id, request_key, kind, provider, evidence, asset, units)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     on conflict (tenant_id, request_key) do nothing
     returning ${COLUMNS}`,
    [input.tenantId, input.intentId ?? null, input.requestKey, input.kind, input.provider, input.evidence, JSON.stringify(input.amount.asset), input.amount.units.toString(10)],
  );
  if (rows[0]) return { leg: toLeg(rows[0]), replayed: false };

  const existing = await tx.query<LegRow>(`select ${COLUMNS} from legs where tenant_id = $1 and request_key = $2`, [input.tenantId, input.requestKey]);
  const leg = existing.rows[0] ? toLeg(existing.rows[0]) : undefined;
  if (!leg) throw new Error('leg creation conflicted but the existing leg is not visible for this tenant');
  const same =
    leg.kind === input.kind &&
    leg.provider === input.provider &&
    leg.evidence === input.evidence &&
    leg.intentId === (input.intentId ?? null) &&
    leg.amount.units === input.amount.units &&
    assetKey(leg.amount.asset) === assetKey(input.amount.asset); // jsonb does not preserve key order, so compare by canonical key
  if (!same) throw new Error(`request key ${input.requestKey} was already used with a different request`);
  return { leg, replayed: true };
}

export async function getLeg(tx: Tx, tenantId: string, legId: string): Promise<Leg | undefined> {
  const { rows } = await tx.query<LegRow>(`select ${COLUMNS} from legs where tenant_id = $1 and id = $2`, [tenantId, legId]);
  return rows[0] ? toLeg(rows[0]) : undefined;
}

export interface Transition {
  readonly tenantId: string;
  readonly legId: string;
  /** The status the caller believes the leg is in. The move happens only if that is still true (compare-and-set), so two workers cannot both act. */
  readonly from: LegStatus;
  readonly to: LegStatus;
  readonly reason: string;
  readonly providerRef?: string;
}

/**
 * Move a leg along the state machine. Returns false if the leg was no longer in `from` (someone else moved it first).
 * An edge the database does not list throws, whatever this function thinks.
 */
export async function transitionLeg(tx: Tx, t: Transition): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update legs set status = $4, status_reason = $5, provider_ref = coalesce($6, provider_ref)
      where tenant_id = $1 and id = $2 and status = $3`,
    [t.tenantId, t.legId, t.from, t.to, t.reason.slice(0, 500), t.providerRef ?? null],
  );
  return rowCount === 1;
}

/** Count one more lookup that could not tell us what happened. Returns the new total. */
export async function recordInconclusiveLookup(tx: Tx, tenantId: string, legId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    'update legs set inconclusive_lookups = inconclusive_lookups + 1 where tenant_id = $1 and id = $2 returning inconclusive_lookups as n',
    [tenantId, legId],
  );
  if (!rows[0]) throw new Error('leg not found for this tenant');
  return rows[0].n;
}
