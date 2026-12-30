#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-prog-test-'));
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

  await runCase('W2C_S37_T1_invalid_bigint_currency_string_guarded', true, async () => {
    await assert.rejects(
      () => call('compute_retention_deduction', { current_claim_amount: 'abc', retention_bps: 300 }),
      (e) => e.code === 'INVALID_AMOUNT'
    );
    await assert.rejects(
      () => call('compute_retention_deduction', { current_claim_amount: '100.999', retention_bps: 300 }),
      (e) => e.code === 'INVALID_AMOUNT'
    );
  });

  await runCase('W2C_S37_T2_negative_credit_adjustment_rounding', true, async () => {
    const res = await call('compute_retention_deduction', { current_claim_amount: '-100.50', retention_bps: 300 });
    assert.equal(res.ok, true);
    assert.equal(res.retention_cents, -302, 'symmetric half-up rounding on -100.50 * 3% must yield -302 cents, not -301');
    assert.equal(res.retention_formatted, '-3.02');
  });

  await runCase('W2C_S37_T3_boq_overbill_and_unit_price_tampering', true, async () => {
    const boq = 'item_code,contract_qty,contract_unit_price\nA01,100,500.00\n';
    const claim = 'item_code,item_name,unit,contract_qty,contract_unit_price,period_qty,cumulative_qty\nA01,Concrete,m3,100,520.00,20,115\n';
    const res = await call('audit_progress_payment_claim', { boq_csv_text: boq, claim_csv_text: claim, retention_bps: 300 });
    assert.equal(res.ok, true);
    assert.ok(res.summary.over_qty >= 1, 'must flag cumulative qty > 100% BOQ');
    assert.ok(res.summary.price_mismatch >= 1, 'must flag altered unit price vs contract baseline');
  });

  await runCase('W2C_S37_T4_sandbox_path_escape_blocked', true, async () => {
    await assert.rejects(
      () => call('audit_progress_payment_claim', { boq_csv_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-construction-progress-pay-audit', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
