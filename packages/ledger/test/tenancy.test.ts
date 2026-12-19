import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { USD } from '@edge-payments/domain';
import { assertSafeRuntimeRole, createAccount, reserveFunds, withTenant } from '../src/index.ts';
import { asRole, createTestDb, fund, outcome, rejects, seedTenant, usd, type RuntimeRole, type TestDb, type Wallet } from './helpers.ts';

const TABLES = ['tenants', 'accounts', 'account_balances', 'journal_entries', 'journal_lines', 'reservations'] as const;
const ROLES: RuntimeRole[] = ['app_rw', 'worker', 'readonly', 'migrator'];
const tenantColumn = (table: string) => (table === 'tenants' ? 'id' : 'tenant_id');

describe('tenant isolation and least-privilege roles (real Postgres 16)', () => {
  let db: TestDb;
  let a: Wallet;
  let b: Wallet;

  before(async () => {
    db = await createTestDb();
    // Seeded as the administrative user, then every assertion below runs as a restricted role.
    a = await seedTenant(db.pool, USD, 'a');
    b = await seedTenant(db.pool, USD, 'b');
    for (const w of [a, b]) {
      await fund(db.pool, w, 10_000n, `seed-fund-${w.tenantId}`);
      await withTenant(db.pool, w.tenantId, (tx) =>
        reserveFunds(tx, { tenantId: w.tenantId, idempotencyKey: `seed-hold-${w.tenantId}`, available: w.available, reserved: w.reserved, amount: usd(1_000n), evidence: 'mock' }),
      );
    }
  });
  after(async () => {
    await db.close();
  });

  it('every table has row-level security enabled AND forced, including any future table that carries a tenant_id', async () => {
    const { rows } = await db.pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'schema_migrations'
          and (c.relname = 'tenants' or exists (select 1 from pg_attribute at where at.attrelid = c.oid and at.attname = 'tenant_id' and not at.attisdropped))`,
    );
    const seen = rows.map((r) => r.relname).sort();
    for (const table of TABLES) assert.ok(seen.includes(table), `${table} not found`);
    for (const r of rows) {
      assert.ok(r.relrowsecurity, `${r.relname}: row-level security is not enabled`);
      assert.ok(r.relforcerowsecurity, `${r.relname}: row-level security is not FORCED (the owner would bypass it)`);
    }
  });

  it('the four roles exist and none can log in, be superuser, or bypass row-level security', async () => {
    const { rows } = await db.pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>(
      `select rolname, rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname in ('migrator','app_rw','worker','readonly') order by rolname`,
    );
    assert.deepEqual(rows.map((r) => r.rolname), ['app_rw', 'migrator', 'readonly', 'worker']);
    for (const r of rows) {
      assert.equal(r.rolsuper, false, `${r.rolname} is superuser`);
      assert.equal(r.rolbypassrls, false, `${r.rolname} has BYPASSRLS`);
      assert.equal(r.rolcanlogin, false, `${r.rolname} can log in`);
    }
  });

  for (const role of ROLES) {
    describe(`as ${role}`, () => {
      it('sees only its own tenant’s rows in every table (cross-tenant read returns nothing)', async () => {
        await asRole(db.pool, role, a.tenantId, async (tx) => {
          for (const table of TABLES) {
            const col = tenantColumn(table);
            const other = await tx.query<{ n: string }>(`select count(*) n from ${table} where ${col} <> $1`, [a.tenantId]);
            const own = await tx.query<{ n: string }>(`select count(*) n from ${table} where ${col} = $1`, [a.tenantId]);
            assert.equal(Number(other.rows[0]!.n), 0, `${role} saw another tenant's rows in ${table}`);
            assert.ok(Number(own.rows[0]!.n) > 0, `${role} could not see its own rows in ${table}`);
          }
        });
      });

      it('sees nothing at all when no tenant is declared (fails closed)', async () => {
        await asRole(db.pool, role, null, async (tx) => {
          for (const table of TABLES) {
            const { rows } = await tx.query<{ n: string }>(`select count(*) n from ${table}`);
            assert.equal(Number(rows[0]!.n), 0, `${role} saw rows in ${table} with no tenant declared`);
          }
        });
      });

      it('cannot update or delete another tenant’s rows (error or zero rows, never success)', async () => {
        await asRole(db.pool, role, a.tenantId, async (tx) => {
          for (const table of TABLES) {
            const col = tenantColumn(table);
            const touch = table === 'tenants' ? `update tenants set name = name where id = $1` : `update ${table} set tenant_id = tenant_id where tenant_id = $1`;
            for (const sql of [touch, `delete from ${table} where ${col} = $1`]) {
              const result = await outcome(tx, sql, [b.tenantId]);
              assert.ok('error' in result || result.rows === 0, `${role}: "${sql}" changed another tenant's rows`);
            }
          }
        });
      });
    });
  }

  it('app_rw can create an account for its own tenant, and a balance row appears; a foreign tenant_id is refused', async () => {
    await asRole(db.pool, 'app_rw', a.tenantId, async (tx) => {
      const account = await createAccount(tx, { tenantId: a.tenantId, code: `assets:new-${randomBytes(3).toString('hex')}`, asset: USD, kind: 'asset' });
      const { rows } = await tx.query(`select 1 from account_balances where account_id = $1 and tenant_id = $2`, [account.id, a.tenantId]);
      assert.equal(rows.length, 1);
      const foreign = await outcome(tx, `insert into accounts (tenant_id, code, asset_key, kind) values ($1, 'assets:sneaky', 'fiat:USD', 'asset')`, [b.tenantId]);
      assert.ok('error' in foreign && /row-level security/.test(foreign.error), `expected a row-level security refusal, got ${JSON.stringify(foreign)}`);
    });
  });

  it('no role can write the ledger tables directly; the posting functions are the only door', async () => {
    const attempts = [
      `insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence) values ('${a.tenantId}', 'direct', 'h', 'r', 'mock')`,
      `insert into journal_lines (entry_id, tenant_id, account_id, asset_key, side, units) values (gen_random_uuid(), '${a.tenantId}', '${a.available.id}', 'fiat:USD', 'debit', 1)`,
      `update account_balances set balance = 999999`,
      `delete from reservations`,
      `insert into reservations (tenant_id, hold_entry_id, available_account, reserved_account) values ('${a.tenantId}', gen_random_uuid(), '${a.available.id}', '${a.reserved.id}')`,
    ];
    for (const role of ['app_rw', 'worker', 'readonly'] as const) {
      await asRole(db.pool, role, a.tenantId, async (tx) => {
        for (const sql of attempts) {
          const result = await outcome(tx, sql);
          assert.ok('error' in result && /permission denied/.test(result.error), `${role}: expected permission denied for "${sql.slice(0, 40)}...", got ${JSON.stringify(result)}`);
        }
      });
    }
  });

  it('app_rw and worker can post through post_entry for their own tenant; readonly cannot', async () => {
    const lines = (w: Wallet) =>
      JSON.stringify([
        { account_id: w.receivable.id, side: 'debit', units: '40' },
        { account_id: w.available.id, side: 'credit', units: '40' },
      ]);
    for (const role of ['app_rw', 'worker'] as const) {
      await asRole(
        db.pool,
        role,
        a.tenantId,
        async (tx) => {
          const { rows } = await tx.query(`select * from post_entry($1, $2, 'via role', 'mock', $3::jsonb)`, [a.tenantId, `role-${role}`, lines(a)]);
          assert.equal(rows[0].replayed, false);
        },
        { commit: true },
      );
    }
    await asRole(db.pool, 'readonly', a.tenantId, async (tx) => {
      const result = await outcome(tx, `select * from post_entry($1, 'ro', 'x', 'mock', $2::jsonb)`, [a.tenantId, lines(a)]);
      assert.ok('error' in result && /permission denied/.test(result.error));
    });
  });

  it('posting for a different tenant than the one declared is refused, and so is using another tenant’s accounts', async () => {
    await asRole(db.pool, 'app_rw', a.tenantId, async (tx) => {
      const mismatch = await outcome(tx, `select * from post_entry($1, 'mm', 'x', 'mock', $2::jsonb)`, [
        b.tenantId,
        JSON.stringify([
          { account_id: b.receivable.id, side: 'debit', units: '1' },
          { account_id: b.available.id, side: 'credit', units: '1' },
        ]),
      ]);
      assert.ok('error' in mismatch && /tenant mismatch/.test(mismatch.error));
      const foreignAccounts = await outcome(tx, `select * from post_entry($1, 'fa', 'x', 'mock', $2::jsonb)`, [
        a.tenantId,
        JSON.stringify([
          { account_id: b.receivable.id, side: 'debit', units: '1' },
          { account_id: b.available.id, side: 'credit', units: '1' },
        ]),
      ]);
      assert.ok('error' in foreignAccounts && /does not exist for this tenant/.test(foreignAccounts.error));
    });
  });

  it('the declared tenant is scoped to one transaction and cannot leak to the next user of a pooled connection', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('set role app_rw'); // session-level, like a pooled application connection
      await client.query('begin');
      await client.query(`select set_config('app.tenant_id', $1, true)`, [a.tenantId]);
      const inside = await client.query<{ n: string }>('select count(*) n from accounts');
      assert.ok(Number(inside.rows[0]!.n) > 0);
      await client.query('commit');
      await client.query('begin');
      const after = await client.query<{ n: string }>('select count(*) n from accounts');
      assert.equal(Number(after.rows[0]!.n), 0, 'tenant leaked into the next transaction');
      await client.query('commit');
    } finally {
      await client.query('reset role').catch(() => undefined);
      client.release();
    }
  });

  it('a line, balance or reservation cannot reference another tenant’s account, even by raw SQL as the administrator', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ id: string }>(
        `insert into journal_entries (tenant_id, idempotency_key, payload_hash, reference, evidence)
         values ($1, 'cross-fk', 'h', 'raw', 'mock') returning id`,
        [a.tenantId],
      );
      await rejects(
        client.query(
          `insert into journal_lines (entry_id, tenant_id, account_id, asset_key, side, units)
           values ($1, $2, $3, 'fiat:USD', 'debit', 1)`,
          [rows[0]!.id, a.tenantId, b.receivable.id],
        ),
        /foreign key/,
      );
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });

  describe('startup safety check (ADR-005: never run as a superuser or a BYPASSRLS role)', () => {
    it('refuses a superuser connection', async () => {
      await rejects(assertSafeRuntimeRole(db.pool), /superuser/);
    });

    it('accepts each of the four runtime roles', async () => {
      for (const role of ROLES) await asRole(db.pool, role, null, (tx) => assertSafeRuntimeRole(tx));
    });

    it('refuses a role that has BYPASSRLS', async () => {
      const probe = `bypass_probe_${randomBytes(4).toString('hex')}`;
      await db.pool.query(`create role ${probe} nologin bypassrls`);
      try {
        const client = await db.pool.connect();
        try {
          await client.query('begin');
          await client.query(`set local role ${probe}`);
          await rejects(assertSafeRuntimeRole(client), /BYPASSRLS/);
        } finally {
          await client.query('rollback').catch(() => undefined);
          client.release();
        }
      } finally {
        await db.pool.query(`drop role ${probe}`);
      }
    });
  });
});
