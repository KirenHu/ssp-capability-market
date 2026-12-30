#!/usr/bin/env node
/**
 * Standalone End-to-End & Dirty-Data Boundary Test Suite
 * for ssp-cap-codegraph-blast-radius
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-codegraph-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const callTool = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  async function runCase(name, dirty, fn) {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - start });
    } catch (err) {
      results.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - start, error: err?.message || String(err) });
    }
  }

  // Case 0: E2E index + blast radius on linear dependency chain
  await runCase('e2e_index_and_blast_radius', false, async () => {
    const repo = sandbox.resolve('linear_repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'core.js'), 'export function compute(x) { return x * 2; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'service.js'), 'import { compute } from "./core.js";\nexport function run(x) { return compute(x) + 1; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'api.js'), 'import { run } from "./service.js";\nexport function handler() { return run(5); }\n', 'utf8');

    const idx = await callTool('index_codebase_graph', { repo_path: 'linear_repo', full: true });
    assert.equal(idx.nodes.length, 3);
    assert.ok(idx.edges.length >= 2);

    const blast = await callTool('compute_blast_radius', {
      repo_path: 'linear_repo',
      target_file: 'core.js',
      full: true,
    });
    const impacted = new Set(blast.impacted_files.map((m) => m.module));
    assert.ok(impacted.has('service.js'), '1-hop caller service.js must be impacted');
    assert.ok(impacted.has('api.js'), '2-hop caller api.js must be impacted');
  });

  // T1: 3-node circular dependency (A->B->C->A) + self-import (D->D) Tarjan SCC
  await runCase('T1_three_node_cycle_tarjan', true, async () => {
    const repo = sandbox.resolve('cycle_repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.js'), 'import { b } from "./b.js";\nexport const a = () => b();\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'b.js'), 'import { c } from "./c.js";\nexport const b = () => c();\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'c.js'), 'import { a } from "./a.js";\nexport const c = () => a();\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'd.js'), 'import { d } from "./d.js";\nexport const d = () => 1;\n', 'utf8');

    const audit = await callTool('audit_architecture_cycles', { repo_path: 'cycle_repo', full: true });
    assert.ok(audit.cycles.length >= 1, 'Must detect Tarjan SCC cycle');
    const threeCycle = audit.cycles.find((c) => c.size === 3);
    assert.ok(threeCycle, 'Must find exact 3-node cycle A->B->C->A');
    const mods = new Set(threeCycle.modules);
    assert.ok(mods.has('a.js') && mods.has('b.js') && mods.has('c.js'));
  });

  // T2: Non-existent target_file + binary NUL blob / broken syntax file
  await runCase('T2_missing_target_and_broken_syntax', true, async () => {
    const repo = sandbox.resolve('corrupt_repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'valid.ts'), 'export const ok: number = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'corrupt.ts'), Buffer.from([0x00, 0xff, 0xfe, 0x00, 0x7b, 0x7b, 0x21, 0x40]));

    const idx = await callTool('index_codebase_graph', { repo_path: 'corrupt_repo', full: true });
    assert.ok(idx.nodes.some((n) => n.id === 'valid.ts'), 'Must index valid.ts despite sibling binary corrupt.ts');

    await assert.rejects(
      () => callTool('compute_blast_radius', { repo_path: 'corrupt_repo', target_file: 'nonexistent.ts' }),
      /E_TARGET_NOT_FOUND/
    );
  });

  // T3: Symlink loop inside repo + traversal rejection
  await runCase('T3_symlink_loop_and_traversal', true, async () => {
    const repo = sandbox.resolve('loop_repo');
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(repo, 'main.js'), 'export const x = 1;\n', 'utf8');
    fs.symlinkSync('..', path.join(sub, 'loop'));

    const t0 = Date.now();
    const idx = await callTool('index_codebase_graph', { repo_path: 'loop_repo', full: true });
    assert.ok(Date.now() - t0 < 10000, 'Symlink loop must terminate quickly without infinite recursion');
    assert.ok(idx.nodes.some((n) => n.id === 'main.js'));

    await assert.rejects(
      () => callTool('index_codebase_graph', { repo_path: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => callTool('compute_blast_radius', { repo_path: 'loop_repo', target_file: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const escRepo = sandbox.resolve('esc_sym_repo');
    fs.mkdirSync(escRepo, { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(escRepo, 'evil.js'));
    await assert.rejects(
      () => callTool('index_codebase_graph', { repo_path: 'esc_sym_repo' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  // T4: Empty directory with 0 modules
  await runCase('T4_empty_directory_zero_modules', true, async () => {
    const emptyRepo = sandbox.resolve('empty_repo');
    fs.mkdirSync(emptyRepo, { recursive: true });
    const idx = await callTool('index_codebase_graph', { repo_path: 'empty_repo', full: true });
    assert.equal(idx.nodes.length, 0);
    assert.equal(idx.edges.length, 0);
    const audit = await callTool('audit_architecture_cycles', { repo_path: 'empty_repo', full: true });
    assert.equal(audit.cycles.length, 0);
    assert.ok(Number.isFinite(audit.health_score));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-codegraph-blast-radius',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
