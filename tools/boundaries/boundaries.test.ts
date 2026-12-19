import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const checker = path.join(repoRoot, 'tools', 'boundaries', 'check.ts');

function run(target: string) {
  const result = spawnSync(process.execPath, [checker, target, '--json'], { cwd: repoRoot, encoding: 'utf8' });
  assert.ok(result.stdout, `checker produced no output: ${result.stderr}`);
  const report = JSON.parse(result.stdout) as { violations: { rule: string }[] };
  return { status: result.status, rules: report.violations.map((v) => v.rule) };
}

describe('package boundaries (ADR-001)', () => {
  it('the real packages have no boundary violations', () => {
    const { status, rules } = run('.');
    assert.deepEqual(rules, []);
    assert.equal(status, 0);
  });

  it('the committed negative fixtures are caught, so the rules really fail', () => {
    const { status, rules } = run('tools/boundaries/fixtures');
    assert.ok(rules.includes('providers-isolated'), 'a provider importing the ledger must be rejected');
    assert.ok(rules.includes('core-no-upward'), 'policy importing orchestration must be rejected');
    assert.notEqual(status, 0);
  });
});
