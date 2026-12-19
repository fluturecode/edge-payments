// A learning aid, not product code: runs money flows against the real ledger and explains each step in plain English.
//   pnpm walkthrough                      run every scenario
//   pnpm walkthrough card-top-up --calls  also show the exact function calls, their inputs and what came back
//   pnpm walkthrough --list               list scenarios
// Needs the local database: pnpm db:up
import { randomBytes } from 'node:crypto';
import { createPool, migrate, type Pool } from '../../packages/ledger/src/index.ts';
import { scenarios, type Runtime } from './scenarios.ts';

const ADMIN_URL = process.env['EDGE_TEST_DATABASE_URL'] ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

const args = process.argv.slice(2);
const showCalls = args.includes('--calls');
const wanted = args.filter((a) => !a.startsWith('--'));

if (args.includes('--list')) {
  for (const s of scenarios) console.log(`${s.name.padEnd(20)} [${s.evidence}] ${s.title}`);
  process.exit(0);
}

const selected = wanted.length ? scenarios.filter((s) => wanted.includes(s.name)) : scenarios;
const unknown = wanted.filter((w) => !scenarios.some((s) => s.name === w));
if (unknown.length) {
  console.error(`Unknown scenario: ${unknown.join(', ')}. Try --list.`);
  process.exit(2);
}

const admin: Pool = createPool(ADMIN_URL, 2);
const dbName = `walkthrough_${randomBytes(4).toString('hex')}`;
let pool: Pool | undefined;
let failed = false;
try {
  try {
    await admin.query(`create database ${dbName}`);
  } catch (error) {
    console.error(`Cannot reach the database at ${ADMIN_URL}. Start it with: pnpm db:up\n(${(error as Error).message})`);
    process.exit(1);
  }
  pool = createPool(ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`), 30);
  // Dropping the scratch database at the end closes any idle connection; that is expected, not an error.
  pool.on('error', () => undefined);
  await migrate(pool);
  const runtime: Runtime = { pool, showCalls };
  for (const scenario of selected) {
    console.log(`\n${'='.repeat(78)}\nSCENARIO: ${scenario.title}\nEvidence: ${scenario.evidence} (${scenario.evidenceNote})\n${'='.repeat(78)}`);
    await scenario.run(runtime);
  }
  console.log('\nDone. Everything above ran against a real Postgres database that is deleted afterwards.');
} catch (error) {
  failed = true;
  console.error(`\nWalkthrough failed: ${(error as Error).stack ?? error}`);
} finally {
  await pool?.end();
  await admin.query(`drop database if exists ${dbName} with (force)`).catch(() => undefined);
  await admin.end();
}
process.exit(failed ? 1 : 0);
