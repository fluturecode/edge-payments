import { assetKey, makeAmount, parseUnits, type Amount, type AssetId } from '@edge-payments/domain';
import type { Evidence, Tx } from '@edge-payments/ledger';
import type { LegStatus } from './legs.ts';

export const INTENT_KINDS = ['payout', 'card_top_up'] as const;
export type IntentKind = (typeof INTENT_KINDS)[number];

export const INTENT_STATUSES = ['CREATED', 'RESERVED', 'EXECUTING', 'SETTLED', 'FAILED', 'RETURNED', 'CANCELED', 'EXCEPTION'] as const;
export type IntentStatus = (typeof INTENT_STATUSES)[number];

/** The legal moves of an intent. The database enforces the same table (migration 004); a test pins the two together. */
export const LEGAL_INTENT_TRANSITIONS: Readonly<Record<IntentStatus, readonly IntentStatus[]>> = {
  CREATED: ['RESERVED', 'EXECUTING', 'FAILED', 'CANCELED', 'EXCEPTION'],
  RESERVED: ['EXECUTING', 'FAILED', 'CANCELED', 'EXCEPTION'],
  EXECUTING: ['SETTLED', 'FAILED', 'RETURNED', 'CANCELED', 'EXCEPTION'],
  SETTLED: ['RETURNED', 'EXCEPTION'],
  FAILED: [],
  RETURNED: [],
  CANCELED: [],
  EXCEPTION: [],
};

/**
 * An intent's status is derived from its legs, never set by hand. Pure, so it can be tested exhaustively.
 *  - Any leg in EXCEPTION makes the intent EXCEPTION: a human must look.
 *  - A mix of settled and failed legs is a partial outcome we do not model yet, so it is EXCEPTION too (honest, not guessed).
 *  - Legs that have only been planned or are mid-submit have not confirmed anything: the intent has not started executing.
 */
export function deriveIntentStatus(legs: readonly LegStatus[], hasReservation: boolean): IntentStatus {
  const idle: IntentStatus = hasReservation ? 'RESERVED' : 'CREATED';
  if (legs.length === 0) return idle;
  if (legs.includes('EXCEPTION')) return 'EXCEPTION';
  const every = (...set: LegStatus[]) => legs.every((s) => set.includes(s));
  if (every('SETTLED')) return 'SETTLED';
  if (every('FAILED')) return 'FAILED';
  if (every('CANCELED')) return 'CANCELED';
  if (every('FAILED', 'CANCELED')) return 'FAILED';
  if (every('SETTLED', 'RETURNED', 'FAILED', 'CANCELED')) {
    // Everything has finished, in different ways.
    const wentWrong = legs.includes('FAILED') || legs.includes('CANCELED');
    const moneyMoved = legs.includes('SETTLED') || legs.includes('RETURNED');
    if (wentWrong && moneyMoved) return 'EXCEPTION'; // a partial outcome we do not model yet: a human decides, nothing is guessed
    return 'RETURNED'; // the only mixes left are RETURNED with SETTLED or RETURNED alone
  }
  if (legs.some((s) => s === 'SUBMITTED' || s === 'PENDING' || s === 'UNKNOWN' || s === 'SETTLED' || s === 'RETURNED')) return 'EXECUTING';
  return idle;
}

export interface Intent {
  readonly id: string;
  readonly tenantId: string;
  readonly requestKey: string;
  readonly kind: IntentKind;
  readonly wallet: string;
  readonly provider: string;
  readonly evidence: Evidence;
  readonly amount: Amount;
  readonly reservationId: string | null;
  readonly status: IntentStatus;
}

interface IntentRow {
  id: string;
  tenant_id: string;
  request_key: string;
  kind: IntentKind;
  wallet: string;
  provider: string;
  evidence: Evidence;
  asset: AssetId;
  units: string;
  reservation_id: string | null;
  status: IntentStatus;
}

const COLUMNS = 'id, tenant_id, request_key, kind, wallet, provider, evidence, asset, units::text as units, reservation_id, status';

function toIntent(row: IntentRow): Intent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    requestKey: row.request_key,
    kind: row.kind,
    wallet: row.wallet,
    provider: row.provider,
    evidence: row.evidence,
    amount: makeAmount(row.asset, parseUnits(row.units)),
    reservationId: row.reservation_id,
    status: row.status,
  };
}

export interface NewIntent {
  readonly tenantId: string;
  readonly requestKey: string;
  readonly kind: IntentKind;
  readonly wallet: string;
  readonly provider: string;
  readonly evidence: Evidence;
  readonly amount: Amount;
  /** Required for a payout (the funds hold), forbidden for a top-up. */
  readonly reservationId?: string;
}

/** Create an intent. Idempotent on `requestKey`: the same request returns the original; a different one with the same key is an error. */
export async function createIntent(tx: Tx, input: NewIntent): Promise<{ intent: Intent; replayed: boolean }> {
  const status: IntentStatus = input.reservationId !== undefined ? 'RESERVED' : 'CREATED';
  const { rows } = await tx.query<IntentRow>(
    `insert into intents (tenant_id, request_key, kind, wallet, provider, evidence, asset, units, reservation_id, status)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
     on conflict (tenant_id, request_key) do nothing
     returning ${COLUMNS}`,
    [input.tenantId, input.requestKey, input.kind, input.wallet, input.provider, input.evidence, JSON.stringify(input.amount.asset), input.amount.units.toString(10), input.reservationId ?? null, status],
  );
  if (rows[0]) return { intent: toIntent(rows[0]), replayed: false };
  const existing = await tx.query<IntentRow>(`select ${COLUMNS} from intents where tenant_id = $1 and request_key = $2`, [input.tenantId, input.requestKey]);
  const intent = existing.rows[0] ? toIntent(existing.rows[0]) : undefined;
  if (!intent) throw new Error('intent creation conflicted but the existing intent is not visible for this tenant');
  const same =
    intent.kind === input.kind &&
    intent.wallet === input.wallet &&
    intent.provider === input.provider &&
    intent.evidence === input.evidence &&
    intent.amount.units === input.amount.units &&
    assetKey(intent.amount.asset) === assetKey(input.amount.asset);
  if (!same) throw new Error(`request key ${input.requestKey} was already used with a different request`);
  return { intent, replayed: true };
}

export async function getIntent(tx: Tx, tenantId: string, intentId: string): Promise<Intent | undefined> {
  const { rows } = await tx.query<IntentRow>(`select ${COLUMNS} from intents where tenant_id = $1 and id = $2`, [tenantId, intentId]);
  return rows[0] ? toIntent(rows[0]) : undefined;
}

/**
 * Bring an intent's status in line with its legs. Called in the same transaction that moves a leg, so the two never disagree.
 * Returns the intent's status afterwards. An edge the database does not list throws.
 */
export async function syncIntent(tx: Tx, tenantId: string, intentId: string, reason: string): Promise<IntentStatus> {
  const intent = await tx.query<{ status: IntentStatus; reservation_id: string | null }>(
    'select status, reservation_id from intents where tenant_id = $1 and id = $2 for update',
    [tenantId, intentId],
  );
  const row = intent.rows[0];
  if (!row) throw new Error('intent not found for this tenant');
  const legs = await tx.query<{ status: LegStatus }>('select status from legs where tenant_id = $1 and intent_id = $2', [tenantId, intentId]);
  const derived = deriveIntentStatus(legs.rows.map((l) => l.status), row.reservation_id !== null);
  if (derived === row.status) return row.status;
  await tx.query('update intents set status = $3, status_reason = $4 where tenant_id = $1 and id = $2', [tenantId, intentId, derived, reason.slice(0, 500)]);
  return derived;
}
