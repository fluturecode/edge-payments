import type { Tx } from '@edge-payments/ledger';

/** Outbox and inbox rows share one lease lifecycle: READY -> LEASED -> DONE, or back to READY (retry), or DEAD (a human must look). */
export type WorkTable = 'outbox' | 'inbox';
const TABLES: readonly WorkTable[] = ['outbox', 'inbox'];

function table(name: WorkTable): WorkTable {
  // Table names cannot be bound parameters, so they are checked against an allowlist before being placed in SQL.
  if (!TABLES.includes(name)) throw new Error('unknown work table');
  return name;
}

export interface ClaimOptions {
  /** Names the claimer for operators ("worker-3"). The lease TOKEN, not the name, is what authorizes finishing the row. */
  readonly owner: string;
  readonly limit: number;
  readonly leaseMs: number;
  readonly now: Date;
}

export interface Claimed {
  readonly id: string;
  readonly tenantId: string;
  readonly attempts: number;
  readonly leaseToken: string;
  readonly row: Record<string, unknown>;
}

/**
 * Lease up to `limit` rows that are ready, or whose previous lease has expired (their worker is presumed dead).
 * FOR UPDATE SKIP LOCKED means two workers claiming at the same moment get different rows, never the same one.
 * Each claim gets a fresh token and counts as an attempt. The caller must commit this transaction BEFORE doing the work,
 * so the lease is visible to everyone else.
 */
export async function claim(tx: Tx, name: WorkTable, options: ClaimOptions): Promise<Claimed[]> {
  const t = table(name);
  const arrivedColumn = t === 'outbox' ? 'created_at' : 'received_at';
  if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error('limit must be a positive integer');
  if (!Number.isFinite(options.leaseMs) || options.leaseMs <= 0) throw new Error('leaseMs must be positive');
  // UPDATE ... RETURNING does not promise any row order, so the claimed rows are put back in arrival order explicitly:
  // a worker handling inbox events must see the oldest first.
  const { rows } = await tx.query<Record<string, unknown> & { id: string; tenant_id: string; attempts: number; lease_token: string }>(
    `with claimed as (
       update ${t} w
          set status = 'LEASED',
              lease_owner = $1,
              lease_token = gen_random_uuid(),
              lease_expires_at = $2::timestamptz + make_interval(secs => $3::double precision),
              attempts = w.attempts + 1,
              updated_at = $2::timestamptz
        where w.id in (
          select c.id from ${t} c
           where (c.status = 'READY' and c.available_at <= $2::timestamptz)
              or (c.status = 'LEASED' and c.lease_expires_at <= $2::timestamptz)
           order by c.available_at, c.${arrivedColumn}
           limit $4
           for update skip locked)
        returning w.*)
     select * from claimed order by available_at, ${arrivedColumn}`,
    [options.owner, options.now, options.leaseMs / 1000, options.limit],
  );
  return rows.map((row) => ({ id: row.id, tenantId: row.tenant_id, attempts: row.attempts, leaseToken: row.lease_token, row }));
}

/**
 * Finish a leased row. The update only matches if `token` is still the row's current lease token: a worker whose lease expired and
 * was taken over by another gets `false` and must not act on its result (fencing). Returns whether this caller owned the lease.
 */
export async function complete(tx: Tx, name: WorkTable, id: string, token: string, now: Date, note?: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update ${table(name)}
        set status = 'DONE', completed_at = $3::timestamptz, updated_at = $3::timestamptz, note = $4,
            lease_owner = null, lease_token = null, lease_expires_at = null
      where id = $1 and lease_token = $2 and status = 'LEASED'`,
    [id, token, now, note?.slice(0, 500) ?? null],
  );
  return rowCount === 1;
}

/** Put a leased row back to READY, not to be tried before `availableAt` (backoff). Fenced like `complete`. */
export async function release(tx: Tx, name: WorkTable, id: string, token: string, now: Date, availableAt: Date, note: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update ${table(name)}
        set status = 'READY', available_at = $4::timestamptz, updated_at = $3::timestamptz, note = $5,
            lease_owner = null, lease_token = null, lease_expires_at = null
      where id = $1 and lease_token = $2 and status = 'LEASED'`,
    [id, token, now, availableAt, note.slice(0, 500)],
  );
  return rowCount === 1;
}

/** Give up on a leased row: it will never be claimed again and needs a human. Fenced like `complete`. */
export async function markDead(tx: Tx, name: WorkTable, id: string, token: string, now: Date, note: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update ${table(name)}
        set status = 'DEAD', completed_at = $3::timestamptz, updated_at = $3::timestamptz, note = $4,
            lease_owner = null, lease_token = null, lease_expires_at = null
      where id = $1 and lease_token = $2 and status = 'LEASED'`,
    [id, token, now, note.slice(0, 500)],
  );
  return rowCount === 1;
}
