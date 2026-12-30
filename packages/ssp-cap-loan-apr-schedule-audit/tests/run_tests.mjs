#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { IrrError } from '../src/core/irr.mjs';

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
  // T31_1: 0% interest loan and 360-month mortgage exact cent balance conservation
  await runCase('T31_1_loan_zero_rate_and_exact_cent_balance', true, async () => {
    const zeroRes = await tools.get('loan_schedule_and_audit').handler(
      { action: 'schedule', principal: 100000, annual_rate: 0, term_months: 12 },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(zeroRes.data.totals.interestCents, 0);
    assert.equal(zeroRes.data.totals.principalCents, 10000000);
    assert.equal(zeroRes.data.rows.at(-1).balanceCents, 0);

    const m360 = await tools.get('loan_schedule_and_audit').handler(
      { action: 'schedule', principal: 1000000, annual_rate: 0.0385, term_months: 360 },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(m360.data.totals.principalCents, 100000000);
    assert.equal(m360.data.rows.at(-1).balanceCents, 0);
  });

  // T31_2: IRR all same sign & NaN flows throw IrrError
  await runCase('T31_2_loan_irr_all_same_sign_and_nan_flows_reject', true, async () => {
    await assert.rejects(
      () => tools.get('loan_real_apr').handler({ principal: 100, term_months: 3, flows: [100, 100, 100] }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof IrrError
    );
    await assert.rejects(
      () => tools.get('loan_real_apr').handler({ principal: 1000, term_months: 2, flows: [-1000, Number.NaN, 500] }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof IrrError
    );
  });

  // T31_3: Bank CSV with 3-fen overcharge on period 2 + Chinese date + path traversal rejected
  await runCase('T31_3_loan_bank_csv_audit_and_path_traversal', true, async () => {
    const sched = await tools.get('loan_schedule_and_audit').handler(
      { action: 'schedule', principal: 12000, annual_rate: 6, term_months: 12 },
      { dataDir: sandbox.root, sandbox }
    );
    const lines = ['期数,还款日,本金,利息,余额'];
    for (const r of sched.data.rows) {
      const intr = r.period === 2 ? r.interestCents + 3 : r.interestCents;
      const month = String(r.period).padStart(2, '0');
      lines.push(`${r.period},2026年${month}月15日,${(r.principalCents / 100).toFixed(2)},${(intr / 100).toFixed(2)},${(r.balanceCents / 100).toFixed(2)}`);
    }
    fs.writeFileSync(path.join(sandbox.root, 'bank.csv'), lines.join('\n') + '\n', 'utf8');
    const audit = await tools.get('loan_schedule_and_audit').handler(
      { action: 'audit', principal: 12000, annual_rate: 6, term_months: 12, csv_path: 'bank.csv' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(audit.data.verdict, 'mismatch');
    assert.equal(audit.data.firstDiffPeriod, 2);
    assert.equal(audit.data.totals.interestDiffCents, 3);

    await assert.rejects(
      () => tools.get('loan_schedule_and_audit').handler(
        { action: 'audit', principal: 12000, annual_rate: 6, term_months: 12, csv_path: '../../etc/passwd' },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  // Happy path: real APR calculation
  await runCase('happy_path_real_apr', false, async () => {
    const res = await tools.get('loan_real_apr').handler(
      { principal: 12000, term_months: 12, monthly_fee: 0.6 },
      { dataDir: sandbox.root, sandbox }
    );
    assert.ok(res.data.effectiveApr > 0.13 && res.data.effectiveApr < 0.15);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-loan-apr-schedule-audit', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
