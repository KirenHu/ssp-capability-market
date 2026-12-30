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
  // T03_1: flag injection target (--eval) & path traversal rejected immediately
  await runCase('T03_1_flake_flag_injection_target_reject', true, async () => {
    await assert.rejects(
      () => tools.get('flaky_detect').handler({ repo_dir: '.', target: '--eval=process.exit(1)', framework: 'node', runs: 3 }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.get('flaky_detect').handler({ repo_dir: '.', target: '../../etc/passwd', framework: 'node', runs: 3 }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  // T03_2: truncated JUnit XML & TAP Bail out! handled deterministically
  await runCase('T03_2_flake_malformed_junit_and_tap_bailout', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'bad_junit.xml'), '<testsuite><testcase name="x">', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'bail.tap'), 'TAP version 13\nBail out! database down\n', 'utf8');
    const rXml = await tools.get('flaky_parse_report').handler({ report_path: 'bad_junit.xml', format: 'junit' }, { dataDir: sandbox.root, sandbox });
    assert.equal(rXml.anomaly, true);
    assert.ok(typeof rXml.parse_error === 'string' && rXml.parse_error.length > 0);
    const rTap = await tools.get('flaky_parse_report').handler({ report_path: 'bail.tap', format: 'tap' }, { dataDir: sandbox.root, sandbox });
    assert.equal(rTap.anomaly, true);
    assert.ok(rTap.parsed.tests.some((t) => t.error?.type === 'BailOutError'), 'Must capture TAP Bail out! as BailOutError');
  });

  // T03_3: real deterministic flaky node:test script detected as flaky (2 pass / 2 fail)
  await runCase('T03_3_flake_real_node_test_intermittent_detection', true, async () => {
    const repo = path.join(sandbox.root, 'demo_repo');
    fs.mkdirSync(repo, { recursive: true });
    const testScript = `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const counterFile = path.join(process.cwd(), '.counter.txt');
test('intermittent_case', () => {
  const n = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0;
  fs.writeFileSync(counterFile, String(n + 1));
  assert.equal(n % 2, 0, 'Fail on odd runs with Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload and AKIAIOSFODNN7EXAMPLE');
});
`;
    fs.writeFileSync(path.join(repo, 'flaky.test.mjs'), testScript, 'utf8');
    const res = await tools.get('flaky_detect').handler(
      { repo_dir: 'demo_repo', target: 'flaky.test.mjs', framework: 'node', runs: 4, concurrency: 1 },
      { dataDir: sandbox.root, sandbox }
    );
    const flakyCases = (res.tests || []).filter((t) => t.verdict === 'flaky');
    assert.equal(flakyCases.length, 1, 'Must classify intermittent_case as flaky');
    assert.equal(flakyCases[0].passes, 2);
    assert.equal(flakyCases[0].failures, 2);
    assert.equal(flakyCases[0].failureRate, 50);
    assert.ok(fs.existsSync(path.join(sandbox.root, '.flakefinder')), 'Ledger persisted strictly under --data');
  });

  // T03_4: secret redaction in error logs & history
  await runCase('T03_4_flake_secret_redaction_in_error_logs', true, async () => {
    const hist = await tools.get('flaky_quarantine_ledger').handler({ action: 'history', limit: 10 }, { dataDir: sandbox.root, sandbox });
    const serialized = JSON.stringify(hist);
    assert.ok(!serialized.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT Bearer token must be redacted');
    assert.ok(!serialized.includes('AKIAIOSFODNN7EXAMPLE'), 'AWS key must be redacted');
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-flaky-test-statistical-detector', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
