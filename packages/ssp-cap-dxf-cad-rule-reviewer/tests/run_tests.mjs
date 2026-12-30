#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-dxf';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const cases = [];
  const run = async (name, dirty, fn) => {
    const t0 = Date.now();
    try { await fn(); cases.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 }); }
    catch (e) { cases.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: e?.message || String(e) }); }
  };

  await run('W2C_S57_T1_binary_dxf_and_nul_bytes_rejected', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'bin.dxf'), Buffer.from('AutoCAD Binary DXF\r\n\x1a\x00garbage'));
    await assert.rejects(() => call('review_dxf_cad_drawing', { dxf_path: 'bin.dxf' }), /binary DXF/i);
  });

  await run('W2C_S57_T2_zero_length_and_duplicate_line_rules', true, async () => {
    const dxf = [
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'LINE', '8', 'WALL', '10', '0', '20', '0', '11', '0', '21', '0',
      '0', 'LINE', '8', 'WALL', '10', '0', '20', '0', '11', '100', '21', '0',
      '0', 'LINE', '8', 'WALL', '10', '0', '20', '0', '11', '100', '21', '0',
      '0', 'TEXT', '8', 'NOTE', '10', '5', '20', '5', '40', '2.5', '1', 'CONFIDENTIAL_TITLE',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n');
    fs.writeFileSync(path.join(sandbox.root, 'plan.dxf'), dxf, 'utf8');
    const res = await call('review_dxf_cad_drawing', { dxf_path: 'plan.dxf' });
    const ruleIds = new Set(res.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has('CAD-ZERO-LENGTH'), 'Must emit CAD-ZERO-LENGTH');
    assert.ok(ruleIds.has('CAD-DUPLICATE-GEOMETRY'), 'Must emit CAD-DUPLICATE-GEOMETRY');
    assert.ok(!JSON.stringify(res).includes('CONFIDENTIAL_TITLE'), 'TEXT content must be redacted via SHA-256');
  });

  await run('W2C_S57_T3_malformed_lwpolyline_and_nan_coords', true, async () => {
    const badPoly = [
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'LWPOLYLINE', '8', '0', '90', '2', '10', '10', '20', '20', '10', 'NOT_A_NUM',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n');
    const res = await call('review_dxf_cad_drawing', { dxf_text: badPoly });
    assert.ok(res.findings.some((f) => f.ruleId === 'CAD-PARSE-NUMBER'), 'Must emit CAD-PARSE-NUMBER on malformed LWPOLYLINE');
    if (res.summary?.bounds) {
      assert.ok(res.summary.bounds.min.every(Number.isFinite) && res.summary.bounds.max.every(Number.isFinite));
    }
  });

  await run('W2C_S57_T4_symlink_and_oversized_dxf_blocked', true, async () => {
    fs.symlinkSync('/etc/passwd', path.join(sandbox.root, 'escape.dxf'));
    await assert.rejects(() => call('review_dxf_cad_drawing', { dxf_path: 'escape.dxf' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    fs.writeFileSync(path.join(sandbox.root, 'big.dxf'), '0\nEOF\n' + ' '.repeat(2048), 'utf8');
    await assert.rejects(() => call('review_dxf_cad_drawing', { dxf_path: 'big.dxf', max_bytes: 1024 }), /maxBytes/i);
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-dxf-cad-rule-reviewer', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
