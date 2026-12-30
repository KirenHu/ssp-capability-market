#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-secfix-test-'));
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

  const repo = path.join(sandbox.root, 'proj');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({
    name: 'demo', lockfileVersion: 3, packages: { '': { name: 'demo' }, 'node_modules/lodash': { version: '4.17.21' } }
  }));

  await runCase('W2C_S45_T1_allow_exec_disabled_blocks_command_injection', true, async () => {
    const marker = '/tmp/ssp_pwned_secfix_' + process.pid;
    fs.rmSync(marker, { force: true });
    const res = await call('evaluate_secfix_gate', {
      repo_dir: 'proj',
      contract: { reproduce: ['sh', '-c', `touch ${marker}`] },
    });
    assert.equal(res.exec_disabled, true);
    assert.equal(res.reproduce_check.status, 'refused');
    assert.equal(fs.existsSync(marker), false, 'reproduce command must NEVER execute');
  });

  await runCase('W2C_S45_T2_out_flag_path_traversal_blocked', true, async () => {
    await assert.rejects(
      () => call('evaluate_secfix_gate', { repo_dir: 'proj', contract: {}, out_path: '../../tmp/escape_secfix.json' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    assert.equal(fs.existsSync('/tmp/escape_secfix.json'), false);
  });

  await runCase('W2C_S45_T3_no_git_binary_graceful_unmeasured', true, async () => {
    const res = await call('analyze_code_deps_and_coverage', { repo_dir: 'proj', deps: ['lodash'] });
    assert.equal(res.ok, true);
    assert.equal(res.deps.measured, true);
    assert.equal(res.history.status, 'UNMEASURED');
  });

  await runCase('W2C_S45_T4_malformed_contract_and_anti_bypass_comment', true, async () => {
    fs.writeFileSync(path.join(repo, 'fix.test.js'), '/* eslint-disable no-eval */\ntest.skip("auth bypass", () => {});\n');
    const bad = await call('evaluate_secfix_gate', { repo_dir: 'proj', contract: {} });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length > 0);
    assert.ok(bad.anti_bypass_flags.some((f) => f.rule === 'TEST_SKIP_BYPASS'));
    assert.ok(bad.anti_bypass_flags.some((f) => f.rule === 'LINT_DISABLE_BYPASS'));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-git-secfix-attribution-gate', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
