#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-fi-test-'));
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

  await runCase('T28_1_fi_zero_price_and_neg100_ytm_divzero', true, async () => {
    await assert.rejects(
      () => call('bond_ytm_and_risk_metrics', { action: 'metrics', price: 0, ytm: 3, coupon_rates: [3], years: 3 }),
      /price must be > 0/
    );
    await assert.rejects(
      () => call('bond_ytm_and_risk_metrics', { action: 'metrics', price: 100, ytm: -100, coupon_rates: [3], years: 3 }),
      /ytm must be > -100%/
    );
  });

  await runCase('T28_2_fi_ytm_convergence_and_extreme_premium', true, async () => {
    const highP = await call('bond_ytm_and_risk_metrics', { action: 'ytm', price: 1000, par: 100, coupon_rates: [1, 1, 1], years: 3 });
    assert.equal(highP.ok, true);
    const pv1 = highP.cashflows.reduce((s, c) => s + c.amount / Math.pow(1 + highP.ytm_decimal, c.t), 0);
    assert.ok(Math.abs(pv1 - 1000) < 0.5, `high-price YTM must satisfy PV(y)~=1000, got pv=${pv1}, y=${highP.ytm}`);
    assert.notEqual(highP.ytm, -99.99);

    const lowP = await call('bond_ytm_and_risk_metrics', { action: 'ytm', price: 20, par: 100, coupon_rates: [0, 0, 0], years: 3 });
    const pv2 = lowP.cashflows.reduce((s, c) => s + c.amount / Math.pow(1 + lowP.ytm_decimal, c.t), 0);
    assert.ok(Math.abs(pv2 - 20) < 0.05, `distressed YTM must satisfy PV(y)~=20, got pv=${pv2}`);
  });

  await runCase('T28_3_fi_penny_stock_conversion_value_and_clause_edges', true, async () => {
    const penny = await call('cb_analytics', { stock_price: 0.0001, conversion_price: 100, bond_price: 105 });
    assert.equal(Number.isFinite(penny.conversion_premium_rate), true, 'penny stock premium must be finite');
    assert.ok(penny.conversion_premium_rate > 0);

    const callEdge = await call('cb_analytics', { stock_price: 13.0, conversion_price: 10.0, bond_price: 135 });
    assert.equal(callEdge.clause_flags.forced_redemption, true, 'exact 130% triggers forced_redemption');
    assert.equal(callEdge.clause_flags.downward_revision, false);

    const screen = await call('cb_lookup_and_screen', { action: 'screen' });
    assert.equal(screen.ok, true);
  });

  await runCase('T28_4_fi_seed_path_traversal_and_clean_server_info', true, async () => {
    await assert.rejects(
      () => call('cb_analytics', { seed_path: '../../etc/passwd', stock_price: 10, conversion_price: 10 }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cn-fixedincome-cb-analytics', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
