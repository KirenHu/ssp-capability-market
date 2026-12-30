#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  // T10_1: evil nested quantifier aborts cleanly inside worker timeout
  await runCase('T10_1_redos_evil_nested_quantifier_aborts_cleanly', true, async () => {
    const t0 = Date.now();
    const res = await tools.get('redos_stress_regex').handler(
      { pattern: '^(a+)+$', steps: [12, 20, 26, 30], timeout_ms: 200 },
      { dataDir: sandbox.root, sandbox }
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 4000, `Worker should abort promptly, took ${elapsed}ms`);
    assert.ok(res.verdict === 'exponential' || res.verdict === 'exponential_timeout', `Unexpected verdict: ${res.verdict}`);
    assert.ok(res.findings.some((f) => f.kind === 'nested_quantifier'));
    assert.ok(Array.isArray(res.remediation) && res.remediation.length > 0);
  });

  // T10_2: invalid regex syntax and bogus flags return invalid_regex cleanly
  await runCase('T10_2_redos_invalid_regex_syntax_and_flags', true, async () => {
    const res = await tools.get('redos_stress_regex').handler(
      { pattern: '([a-z', flags: 'gimzzz', timeout_ms: 200 },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.verdict, 'invalid_regex');
    assert.equal(res.timedOut, false);
  });

  // T10_3: path traversal & massive steps DoS guard
  await runCase('T10_3_redos_path_traversal_and_massive_steps_guard', true, async () => {
    await assert.rejects(
      () => tools.get('redos_scan_repository').handler({ target_dir: '../../etc' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.get('redos_stress_regex').handler({ pattern: '^a+$', steps: [100000000] }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'E_INVALID_INPUT'
    );
  });

  // Happy path: repository scan extracts safe & risky regexes
  await runCase('happy_path_repo_scan', false, async () => {
    const repo = path.join(sandbox.root, 'sample_repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'app.js'), 'const safe = /^[a-z0-9]+$/;\nconst risky = /^(a+)+$/;\n');
    const res = await tools.get('redos_scan_repository').handler(
      { target_dir: 'sample_repo', probe_high_risk: true, timeout_ms: 150 },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.files_scanned, 1);
    assert.equal(res.regex_count, 2);
    assert.ok(res.high_risk_count >= 1);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-regex-redos-stress-auditor', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
