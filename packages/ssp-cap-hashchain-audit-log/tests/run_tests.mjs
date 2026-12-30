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
  // W2C_S46_T1: tamper middle line #3 detected at exact seq
  await runCase('W2C_S46_T1_tampered_middle_entry_detected', true, async () => {
    for (let i = 1; i <= 5; i++) {
      await tools.get('append_audit_event').handler(
        { stream: 's1', action: 'op_' + i, actor: 'alice', resource: 'res_' + i, outcome: 'ok' },
        { dataDir: sandbox.root, sandbox }
      );
    }
    const okV = await tools.get('verify_audit_hashchain').handler({ stream: 's1' }, { dataDir: sandbox.root, sandbox });
    assert.equal(okV.valid, true);
    assert.equal(okV.count, 5);

    const logFile = path.join(sandbox.root, 'audit-streams/s1/audit-log/audit.jsonl');
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    lines[2] = lines[2].replace('"op_3"', '"op_X"');
    fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8');

    const badV = await tools.get('verify_audit_hashchain').handler({ stream: 's1' }, { dataDir: sandbox.root, sandbox });
    assert.equal(badV.valid, false);
    assert.equal(badV.firstBad.seq, 3);
    assert.equal(badV.firstBad.reason, 'hash-mismatch');
  });

  // W2C_S46_T2: zero homedir fallback + neutral OCSF schema name
  await runCase('W2C_S46_T2_zero_homedir_fallback_isolation', true, async () => {
    const prevHome = process.env.HOME;
    process.env.HOME = '/nonexistent_audit_home';
    try {
      await tools.get('append_audit_event').handler(
        { stream: 's2', action: 'login', actor: 'bob', resource: 'portal', outcome: 'success' },
        { dataDir: sandbox.root, sandbox }
      );
      const ocsf = await tools.get('export_audit_siem').handler({ stream: 's2', format: 'ocsf' }, { dataDir: sandbox.root, sandbox });
      const arr = JSON.parse(ocsf.data);
      assert.equal(arr[0]['audit.schema'], 'hashchain-audit-log/v1');
      assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(ocsf.data));
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome;
    }
  });

  // W2C_S46_T3: CEF newline and pipe injection escaped
  await runCase('W2C_S46_T3_cef_newline_pipe_injection_escaped', true, async () => {
    await tools.get('append_audit_event').handler(
      { stream: 's3', action: 'access', actor: 'admin|evil\nCEF:0|forged', resource: 'db', outcome: 'deny' },
      { dataDir: sandbox.root, sandbox }
    );
    const cef = await tools.get('export_audit_siem').handler({ stream: 's3', format: 'cef' }, { dataDir: sandbox.root, sandbox });
    const cefLines = cef.data.trim().split('\n');
    assert.equal(cefLines.length, 1, 'Newline injection must NOT split CEF into 2 records');
    assert.ok(cefLines[0].includes('\\nCEF:0'), 'Newline must be escaped');
    const nd = await tools.get('export_audit_siem').handler({ stream: 's3', format: 'ndjson' }, { dataDir: sandbox.root, sandbox });
    assert.equal(nd.data.trim().split('\n').length, 1);
  });

  // W2C_S46_T4: truncated corrupt tail line fails cleanly without SyntaxError crash
  await runCase('W2C_S46_T4_corrupt_truncated_tail_line_detected', true, async () => {
    const logFile = path.join(sandbox.root, 'audit-streams/s2/audit-log/audit.jsonl');
    fs.appendFileSync(logFile, '{"seq":6,"bad', 'utf8');
    const res = await tools.get('verify_audit_hashchain').handler({ stream: 's2' }, { dataDir: sandbox.root, sandbox });
    assert.equal(res.valid, false);
    assert.equal(res.firstBad.reason, 'invalid-json');
    assert.ok(res.errors.length === 1);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-hashchain-audit-log', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
