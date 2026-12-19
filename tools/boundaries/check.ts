/**
 * Package boundary checker for ADR-001.
 *
 * Usage: node tools/boundaries/check.ts <root> [--json]
 * Scans <root>/packages and <root>/apps. Exits 1 if any rule is violated.
 *
 * Built on the TypeScript compiler API (already a dev dependency) so it adds no packages.
 * A committed negative fixture (tools/boundaries/fixtures) proves each rule really fails.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

export interface Violation {
  rule: string;
  from: string;
  to: string;
  comment: string;
}

interface Target {
  kind: 'core' | 'external' | 'local';
  /** Root-relative posix path for local targets; node_modules/<pkg> for external ones. */
  path: string;
  /** Package name for external targets. */
  pkg?: string;
}

interface Rule {
  name: string;
  comment: string;
  violates(from: string, to: Target): boolean;
}

const FRAMEWORKS = new Set(['fastify', 'next', 'react']);

export const RULES: readonly Rule[] = [
  {
    name: 'domain-is-pure',
    comment: 'domain may import only itself, zod and Node core modules: no I/O libraries, frameworks or other packages.',
    violates: (from, to) =>
      from.startsWith('packages/domain/src/') &&
      ((to.kind === 'local' && !to.path.startsWith('packages/domain/')) || (to.kind === 'external' && to.pkg !== 'zod')),
  },
  {
    name: 'provider-contracts-only-domain',
    comment: 'provider-contracts may depend only on domain.',
    violates: (from, to) =>
      from.startsWith('packages/provider-contracts/') &&
      to.kind === 'local' &&
      !to.path.startsWith('packages/domain/') &&
      !to.path.startsWith('packages/provider-contracts/'),
  },
  {
    name: 'providers-isolated',
    comment: 'Provider adapters translate between a provider and the canonical contract. They never touch the ledger, orchestration, policy, reconciliation, the Edge adapter or apps.',
    violates: (from, to) =>
      from.startsWith('packages/providers/') &&
      to.kind === 'local' &&
      /^(packages\/(ledger|orchestration|policy|reconciliation|edge-adapter)\/|apps\/)/.test(to.path),
  },
  {
    name: 'core-no-upward',
    comment: 'ledger, policy and reconciliation depend only on domain, never on orchestration, providers, the Edge adapter or apps.',
    violates: (from, to) =>
      /^packages\/(ledger|policy|reconciliation)\//.test(from) &&
      to.kind === 'local' &&
      /^(packages\/(orchestration|providers|edge-adapter)\/|apps\/)/.test(to.path),
  },
  {
    name: 'no-framework-outside-apps',
    comment: 'Web frameworks (fastify, next, react) belong to apps/* only.',
    violates: (from, to) =>
      from.startsWith('packages/') && to.kind === 'external' && to.pkg !== undefined && FRAMEWORKS.has(to.pkg),
  },
  {
    name: 'edge-sdk-only-in-edge-adapter',
    comment: 'Only packages/edge-adapter may import @edge-protocol/sdk (ADR-010).',
    violates: (from, to) =>
      !from.startsWith('packages/edge-adapter/') && to.kind === 'external' && to.pkg === '@edge-protocol/sdk',
  },
];

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', 'coverage']);

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
  }
}

const CORE = new Set(builtinModules);

function externalPackageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

/** Map an @edge-payments/<name> workspace import to its package entry file. */
function workspaceTarget(specifier: string): string {
  const name = specifier.slice('@edge-payments/'.length).split('/')[0] ?? '';
  if (name.startsWith('providers-')) return `packages/providers/${name.slice('providers-'.length)}/src/index.ts`;
  return `packages/${name}/src/index.ts`;
}

function classify(fromFile: string, specifier: string): Target {
  if (specifier.startsWith('.')) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    return { kind: 'local', path: resolved };
  }
  if (specifier.startsWith('node:') || CORE.has(specifier.split('/')[0] ?? specifier)) {
    return { kind: 'core', path: specifier };
  }
  if (specifier.startsWith('@edge-payments/')) return { kind: 'local', path: workspaceTarget(specifier) };
  const pkg = externalPackageName(specifier);
  return { kind: 'external', path: `node_modules/${pkg}`, pkg };
}

export function check(root: string): Violation[] {
  const files: string[] = [];
  walk(path.join(root, 'packages'), files);
  walk(path.join(root, 'apps'), files);

  const violations: Violation[] = [];
  const graph = new Map<string, string[]>();
  const known = new Set(files.map((f) => path.relative(root, f).split(path.sep).join('/')));

  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const info = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    const edges: string[] = [];
    for (const imported of info.importedFiles) {
      const target = classify(rel, imported.fileName);
      for (const rule of RULES) {
        if (rule.violates(rel, target)) {
          violations.push({ rule: rule.name, from: rel, to: target.path, comment: rule.comment });
        }
      }
      if (target.kind === 'local' && known.has(target.path)) edges.push(target.path);
    }
    graph.set(rel, edges);
  }

  // Circular dependency detection (depth-first search with colors).
  const state = new Map<string, 'visiting' | 'done'>();
  const reported = new Set<string>();
  const visit = (node: string, stack: string[]): void => {
    state.set(node, 'visiting');
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 'visiting') {
        const cycle = [...stack.slice(stack.indexOf(next)), next];
        const key = [...cycle].sort().join('|');
        if (!reported.has(key)) {
          reported.add(key);
          violations.push({
            rule: 'no-circular',
            from: node,
            to: next,
            comment: `Circular dependency: ${cycle.join(' -> ')}`,
          });
        }
      } else if (!state.has(next)) {
        visit(next, [...stack, next]);
      }
    }
    state.set(node, 'done');
  };
  for (const node of graph.keys()) if (!state.has(node)) visit(node, [node]);

  return violations;
}

// CLI entry point
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const root = path.resolve(args.find((a) => !a.startsWith('--')) ?? '.');
  const violations = check(root);
  if (json) {
    console.log(JSON.stringify({ violations }, null, 2));
  } else if (violations.length === 0) {
    console.log('Package boundaries: OK');
  } else {
    for (const v of violations) console.error(`[${v.rule}] ${v.from} -> ${v.to}\n  ${v.comment}`);
    console.error(`\n${violations.length} boundary violation(s)`);
  }
  process.exit(violations.length === 0 ? 0 : 1);
}
