#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-mut-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  // Create mini non-git JS project inside --data
  const projDir = path.join(sandbox.root, 'mini_proj');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'mini', type: 'module' }));
  fs.writeFileSync(path.join(projDir, 'math.js'), 'export function isAdult(age) {\n  return age >= 18;\n}\n');
  fs.writeFileSync(path.join(projDir, 'math.test.js'), `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { isAdult } from './math.js';\ntest('isAdult boundary', () => {\n  assert.equal(isAdult(18), true);\n  assert.equal(isAdult(17), false);\n});\n`);

  await runCase('T05_1_mut_shell_injection_blocked', true, async () => {
    const marker = '/tmp/ssp_pwned_mut_test_' + process.pid;
    fs.rmSync(marker, { force: true });
    await assert.rejects(
      () => call('mutation_run_gate', {
        repo_dir: 'mini_proj',
        files: ['math.js'],
        test_cmd: `node --test math.test.js; touch ${marker}`,
      }),
      /Shell metacharacters|E_UNSAFE_TEST_CMD/
    );
    assert.equal(fs.existsSync(marker), false, 'injected shell command must never execute');
  });

  await runCase('T05_2_mut_zero_assertion_and_secret_slop_detection', true, async () => {
    const slopDir = path.join(sandbox.root, 'slop_proj');
    fs.mkdirSync(slopDir, { recursive: true });
    const rawKey = 'sk-1234567890abcdef12345678';
    fs.writeFileSync(path.join(slopDir, 'bad.test.js'), `test('noop', () => { const x = 1; });\n`);
    fs.writeFileSync(path.join(slopDir, 'app.js'), `export function run(u) { const key = '${rawKey}'; return eval(u); }\n`);
    const audit = await call('mutation_slop_audit', { repo_dir: 'slop_proj', files: ['bad.test.js', 'app.js'] });
    assert.ok(audit.totalFindings > 0, 'must detect slop findings');
    const rules = (audit.findings || []).map((f) => f.rule || f.id || f.category || JSON.stringify(f)).join(' ');
    assert.ok(/assert|eval|secret|unsafe/i.test(rules), 'must flag zero-assertion and eval/secret');
  });

  await runCase('T05_3_mut_non_git_empty_diff_and_homedir_isolation', true, async () => {
    await assert.rejects(
      () => call('mutation_list_mutants', { repo_dir: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const gate = await call('mutation_run_gate', {
      repo_dir: 'mini_proj',
      files: ['math.js'],
      test_cmd: 'node --test math.test.js',
      min_score: 50,
    });
    assert.equal(gate.mutation.baseline.ok, true);
    assert.ok(gate.mutation.total > 0);
    assert.ok(gate.mutation.killed > 0);
    assert.equal(fs.existsSync(path.join(sandbox.root, '.mutation_history', 'history.json')), true);
    const hist = await call('mutation_history', { limit: 5 });
    assert.ok(hist.runs.length >= 1);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-diff-mutation-testing', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
