#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, PKG_ROOT } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-dcf-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('E2E_valid_dcf_comparable_and_workpapers', false, async () => {
    const dcf = await call('valuation_compute_formulas', {
      mode: 'dcf',
      payload: { wacc: 0.10, g: 0.03, fcff_projection: [100, 110, 121], net_debt: 200 },
    });
    assert.equal(dcf.result.outputs.terminal_value.status, 'computed');
    assert.ok(dcf.result.outputs.enterprise_value.value > 0);
    assert.ok(dcf.result.outputs.equity_value.value > 0);

    const comps = await call('valuation_compute_formulas', {
      mode: 'comparable',
      payload: { ps_ttm: [4, 5, 6, 7, 8], pre_money: 500, base_revenue: 100 },
    });
    assert.equal(comps.result.ps.status, 'computed');
  });

  await runCase('T29_1_dcf_g_ge_wacc_and_neg_wacc_guard', true, async () => {
    const r1 = await call('valuation_compute_formulas', {
      mode: 'dcf',
      payload: { wacc: 0.08, g: 0.10, fcff_projection: [100, 110] },
    });
    assert.equal(r1.result.outputs.terminal_value.value, null, 'g >= wacc must NOT emit negative terminal value');
    assert.equal(r1.result.outputs.enterprise_value.value, null);
    assert.match(r1.result.outputs.terminal_value.note, /WACC must exceed perpetual growth g/);

    const r2 = await call('valuation_compute_formulas', {
      mode: 'dcf',
      payload: { wacc: -1.0, g: 0.02, fcff_projection: [100] },
    });
    assert.equal(r2.result.outputs.terminal_value.value, null);
    assert.equal(r2.result.outputs.enterprise_value.value, null);
  });

  await runCase('T29_2_dcf_nan_inf_and_null_projection_element', true, async () => {
    const r1 = await call('valuation_compute_formulas', {
      mode: 'dcf',
      payload: { wacc: 0.10, g: 0.03, fcff_projection: [100, null, 120] },
    });
    assert.equal(r1.result.outputs.enterprise_value.value, null);
    assert.match(r1.result.outputs.enterprise_value.note, /missing or non-finite/);

    // Directly test Python _num / compute_ratios with float('nan') and float('inf') -> strict RFC 8259 JSON
    const pyExe = opts.python || process.env.SSP_PYTHON || 'python3';
    const out = execFileSync(pyExe, ['-B', '-c', `
import json, math, sys
sys.path.insert(0, sys.argv[1])
import valuation_skill as s
assert s._num(float('nan')) is None
assert s._num(float('inf')) is None
r = s.compute_ratios({"is": {"revenue": float('nan'), "net_income": float('inf')}, "bs": {}, "cf": {}})
print(json.dumps(r, allow_nan=False))
`, path.join(PKG_ROOT, 'src/core/core')], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.profitability.net_margin, null);
  });

  await runCase('T29_3_val_irr_zero_neg_and_sandbox_traversal', true, async () => {
    const irr = await call('valuation_compute_formulas', {
      mode: 'irr',
      payload: { invest: -100, exit_value: 200, years: 0 },
    });
    assert.equal(irr.result.irr, null);

    await assert.rejects(
      () => call('valuation_run_workpapers', { base_dir: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-corporate-dcf-comps-valuation', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
