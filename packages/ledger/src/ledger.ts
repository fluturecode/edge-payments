import { assetKey, defaultAssetRegistry, type Amount, type AssetId, type AssetRegistry } from '@edge-payments/domain';
import type { Tx } from './db.ts';

export type AccountKind = 'asset' | 'liability' | 'revenue' | 'expense' | 'clearing';
export type Side = 'debit' | 'credit';
export type Evidence = 'mock' | 'simulated' | 'sandbox' | 'testnet';

export interface Account {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly asset: AssetId;
  readonly kind: AccountKind;
  readonly nonNegative: boolean;
  readonly reservedPool: boolean;
}

export interface Line {
  readonly account: Account;
  readonly side: Side;
  readonly amount: Amount;
}

export interface PostResult {
  readonly entryId: string;
  /** True when this call matched an earlier post with the same idempotency key and payload: nothing new was written. */
  readonly replayed: boolean;
}

export async function createTenant(tx: Tx, name: string): Promise<string> {
  const { rows } = await tx.query<{ id: string }>('insert into tenants (name) values ($1) returning id', [name]);
  return rows[0]!.id;
}

export interface NewAccount {
  readonly tenantId: string;
  readonly code: string;
  readonly asset: AssetId;
  readonly kind: AccountKind;
  readonly nonNegative?: boolean;
  /** Marks a wallet:reserved account whose balance must always equal its held reservations (ADR-004 #7). */
  readonly reservedPool?: boolean;
}

export async function createAccount(tx: Tx, input: NewAccount, registry: AssetRegistry = defaultAssetRegistry): Promise<Account> {
  registry.decimalsOf(input.asset); // fail closed on an unregistered asset
  const nonNegative = input.nonNegative ?? input.reservedPool ?? false;
  const reservedPool = input.reservedPool ?? false;
  const { rows } = await tx.query<{ id: string }>(
    `insert into accounts (tenant_id, code, asset_key, kind, non_negative, is_reserved_pool)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [input.tenantId, input.code, assetKey(input.asset), input.kind, nonNegative, reservedPool],
  );
  return { id: rows[0]!.id, tenantId: input.tenantId, code: input.code, asset: input.asset, kind: input.kind, nonNegative, reservedPool };
}

/** Find an account by its chart-of-accounts code. Returns undefined when the tenant has no such account in that asset. */
export async function findAccount(tx: Tx, tenantId: string, code: string, asset: AssetId): Promise<Account | undefined> {
  const { rows } = await tx.query<{ id: string; kind: AccountKind; non_negative: boolean; is_reserved_pool: boolean }>(
    'select id, kind, non_negative, is_reserved_pool from accounts where tenant_id = $1 and code = $2 and asset_key = $3',
    [tenantId, code, assetKey(asset)],
  );
  const row = rows[0];
  return row ? { id: row.id, tenantId, code, asset, kind: row.kind, nonNegative: row.non_negative, reservedPool: row.is_reserved_pool } : undefined;
}

export interface PostEntryInput {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly reference: string;
  readonly evidence: Evidence;
  readonly lines: readonly Line[];
}

function toLineJson(lines: readonly Line[]): string {
  return JSON.stringify(
    lines.map((line) => {
      if (assetKey(line.amount.asset) !== assetKey(line.account.asset)) {
        throw new Error(`line asset does not match account ${line.account.code}`);
      }
      return { account_id: line.account.id, side: line.side, units: line.amount.units.toString(10) };
    }),
  );
}

/** Post a journal entry through the database's only write path. Balance is enforced by the database, not here. */
export async function postEntry(tx: Tx, input: PostEntryInput): Promise<PostResult> {
  const { rows } = await tx.query<{ entry_id: string; replayed: boolean }>(
    'select entry_id, replayed from post_entry($1, $2, $3, $4, $5::jsonb)',
    [input.tenantId, input.idempotencyKey, input.reference, input.evidence, toLineJson(input.lines)],
  );
  return { entryId: rows[0]!.entry_id, replayed: rows[0]!.replayed };
}

/** Compensating entry with every side flipped. The original stays visible and linked. */
export async function reverseEntry(tx: Tx, tenantId: string, entryId: string, idempotencyKey: string, reference: string): Promise<PostResult> {
  const { rows } = await tx.query<{ entry_id: string; replayed: boolean }>(
    'select entry_id, replayed from reverse_entry($1, $2, $3, $4)',
    [tenantId, entryId, idempotencyKey, reference],
  );
  return { entryId: rows[0]!.entry_id, replayed: rows[0]!.replayed };
}

export interface ReserveInput {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly available: Account;
  readonly reserved: Account;
  readonly amount: Amount;
  readonly evidence: Evidence;
  readonly expiresAt?: Date;
}

export async function reserveFunds(tx: Tx, input: ReserveInput): Promise<{ reservationId: string; entryId: string; replayed: boolean }> {
  if (assetKey(input.amount.asset) !== assetKey(input.available.asset)) throw new Error('reservation asset does not match the available account');
  const { rows } = await tx.query<{ reservation_id: string; entry_id: string; replayed: boolean }>(
    'select reservation_id, entry_id, replayed from reserve_funds($1, $2, $3, $4, $5, $6, $7)',
    [
      input.tenantId,
      input.idempotencyKey,
      input.available.id,
      input.reserved.id,
      input.amount.units.toString(10),
      input.evidence,
      input.expiresAt ?? null,
    ],
  );
  const row = rows[0]!;
  return { reservationId: row.reservation_id, entryId: row.entry_id, replayed: row.replayed };
}

/** Release a hold back to available, or consume it into `destination` (for example payout in flight). */
export async function settleReservation(
  tx: Tx,
  input: { tenantId: string; reservationId: string; idempotencyKey: string } & (
    | { outcome: 'released' }
    | { outcome: 'consumed'; destination: Account }
  ),
): Promise<PostResult> {
  const destination = input.outcome === 'consumed' ? input.destination.id : null;
  const { rows } = await tx.query<{ entry_id: string; replayed: boolean }>(
    'select entry_id, replayed from settle_reservation($1, $2, $3, $4, $5)',
    [input.tenantId, input.reservationId, input.idempotencyKey, input.outcome, destination],
  );
  return { entryId: rows[0]!.entry_id, replayed: rows[0]!.replayed };
}

/**
 * Current balance in smallest units as a signed BigInt, parsed from the database's numeric string. Never a JavaScript number.
 * Signed because receivable and clearing accounts may legitimately go negative; wallet accounts cannot (database CHECK).
 */
export async function getBalance(tx: Tx, account: Account): Promise<bigint> {
  const { rows } = await tx.query<{ balance: string }>('select balance::text as balance from account_balances where account_id = $1', [account.id]);
  const row = rows[0];
  if (!row) throw new Error(`no balance row for account ${account.code}`);
  return BigInt(row.balance);
}

export interface BalanceMismatch {
  readonly accountId: string;
  readonly stored: bigint;
  readonly computed: bigint;
}

/** Operational check: stored balances must equal the sum of lines. Returns the mismatches (empty when healthy). */
export async function verifyBalances(tx: Tx, tenantId: string): Promise<BalanceMismatch[]> {
  const { rows } = await tx.query<{ account_id: string; stored: string; computed: string }>(
    'select account_id, stored::text as stored, computed::text as computed from verify_balances($1)',
    [tenantId],
  );
  return rows.map((r) => ({ accountId: r.account_id, stored: BigInt(r.stored), computed: BigInt(r.computed) }));
}
