#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-ar-test-'));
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

  await runCase('T25_1_ar_aging_exact_cents_and_bucket_edges', true, async () => {
    // as_of = 2026-07-01; invoice_date offsets: 0d (2026-07-01), 30d (2026-06-01), 31d (2026-05-31), 60d (2026-05-02), 61d (2026-05-01), 90d (2026-04-02), 91d (2026-04-01), 181d (2026-01-01)
    const csv = [
      'customer,invoice_no,invoice_date,due_date,amount_cents,currency,paid_cents',
      'C1,INV-00,2026-07-01,2026-07-01,10,CNY,0',
      'C1,INV-30,2026-06-01,2026-06-01,20,CNY,0',
      'C2,INV-31,2026-05-31,2026-05-31,100,CNY,0',
      'C2,INV-60,2026-05-02,2026-05-02,200,CNY,0',
      'C3,INV-61,2026-05-01,2026-05-01,300,CNY,0',
      'C3,INV-90,2026-04-02,2026-04-02,400,CNY,0',
      'C4,INV-91,2026-04-01,2026-04-01,500,CNY,0',
      'C5,INV-181,2026-01-01,2026-01-01,600,CNY,0',
    ].join('\n');
    const res = await call('ar_aging_analyze', { csv_text: csv, as_of_date: '2026-07-01' });
    assert.equal(res.ok, true);
    const byKey = Object.fromEntries(res.buckets.map((b) => [b.bucket || b.key, b]));
    assert.equal(byKey['0-30'].outstanding_cents, 30, '0.10 + 0.20 must equal exact 30 cents');
    assert.equal(byKey['31-60'].outstanding_cents, 300);
    assert.equal(byKey['61-90'].outstanding_cents, 700);
    assert.equal(byKey['91-180'].outstanding_cents, 500);
    assert.equal(byKey['180+'].outstanding_cents, 600);
    assert.equal(res.totals.outstanding_cents, 2130);
  });

  await runCase('T25_2_ar_aging_impossible_date_and_overpaid_invoice', true, async () => {
    const badDateCsv = 'customer,invoice_no,invoice_date,due_date,amount_cents,currency,paid_cents\nACME,I1,2026-02-01,2026-02-30,1000,CNY,0\n';
    await assert.rejects(() => call('ar_aging_analyze', { csv_text: badDateCsv, as_of_date: '2026-07-01' }), /E_AR_DATE_INVALID|日期/);

    const overpaidCsv = 'customer,invoice_no,invoice_date,due_date,amount_cents,currency,paid_cents\nACME,I2,2026-02-01,2026-03-01,1000,CNY,1500\n';
    await assert.rejects(() => call('ar_aging_analyze', { csv_text: overpaidCsv, as_of_date: '2026-07-01' }), /E_AR_|已收|大于/);
  });

  await runCase('T25_3_ar_aging_csv_formula_injection_and_traversal', true, async () => {
    const csv = 'customer,invoice_no,invoice_date,due_date,amount_cents,currency,paid_cents\n=SUM(1+1),INV-F1,2026-06-01,2026-06-15,5000,CNY,0\n';
    const exp = await call('ar_aging_export_csv', { csv_text: csv, as_of_date: '2026-07-01', layout: 'summary', out_path: 'aging_out.csv' });
    assert.equal(exp.ok, true);
    const content = fs.readFileSync(path.join(sandbox.root, 'aging_out.csv'), 'utf8');
    assert.ok(content.includes("'=SUM(1+1)"), 'formula cell must be neutralized with leading single quote');

    await assert.rejects(
      () => call('ar_aging_analyze', { csv_path: '../../etc/passwd', as_of_date: '2026-07-01' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('ar_aging_export_csv', { csv_text: csv, as_of_date: '2026-07-01', out_path: '../escape.csv' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-ar-aging-analytics', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
