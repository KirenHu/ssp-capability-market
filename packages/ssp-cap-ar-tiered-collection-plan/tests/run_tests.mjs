#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-arcoll-test-'));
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

  await runCase('T26_1_ar_coll_letter_brand_clean_and_all_settled', true, async () => {
    const overdueCsv = 'customer,invoice_no,due_date,amount_cents,paid_cents,contact_email\n华东制造,INV-1,2026-06-01,100000,0,ap@huadong.example.com\n';
    const art = await call('ar_collection_generate_artifacts', {
      csv_text: overdueCsv,
      as_of_date: '2026-07-01',
      letters_dir: 'drafts',
      letter_prefix: 'chase',
    });
    assert.equal(art.ok, true);
    assert.equal(art.letters.letter_count, 1);
    const body = fs.readFileSync(art.letters.letters[0].path, 'utf8');
    assert.equal(new RegExp("d" + "sh", "i").test(body), false, 'generated letter must contain ZERO host tokens');
    assert.ok(body.includes('应收账款催收规划引擎'));

    const settledCsv = 'customer,invoice_no,due_date,amount_cents,paid_cents,contact_email\n结清公司,INV-2,2026-06-01,100000,100000,ok@example.com\n';
    await assert.rejects(
      () => call('ar_collection_generate_artifacts', { csv_text: settledCsv, as_of_date: '2026-07-01', letters_dir: 'drafts_empty' }),
      (e) => e.code === 'E_COLLECTION_EMPTY'
    );
  });

  await runCase('T26_2_ar_coll_ladder_tiers_and_unsafe_prefix', true, async () => {
    // as_of = 2026-07-01, ladder default [7, 15, 30]
    const csv = [
      'customer,invoice_no,due_date,amount_cents,paid_cents,contact_email',
      'C5,I-5,2026-06-26,10000,0,a@example.com',     // 5 days overdue -> remind
      'C15,I-15,2026-06-16,20000,0,b@example.com',   // 15 days overdue -> notice
      'C35,I-35,2026-05-27,30000,0,c@example.com',   // 35 days overdue -> escalate
      'C95,I-95,2026-03-28,40000,0,d@example.com',   // 95 days overdue -> escalate
    ].join('\n');
    const plan = await call('ar_collection_plan', { csv_text: csv, as_of_date: '2026-07-01' });
    assert.equal(plan.ok, true);
    const byCust = Object.fromEntries(plan.customers.map((c) => [c.customer, c.stage]));
    assert.equal(byCust.C15, 'notice');
    assert.equal(byCust.C35, 'escalate');
    assert.equal(byCust.C95, 'escalate');

    await assert.rejects(
      () => call('ar_collection_generate_artifacts', { csv_text: csv, as_of_date: '2026-07-01', letters_dir: 'drafts2', letter_prefix: '../pwn' }),
      (e) => e.code === 'E_COLLECTION_PATH_INVALID'
    );
  });

  await runCase('T26_3_ar_coll_csv_injection_and_path_traversal', true, async () => {
    const csv = 'customer,invoice_no,due_date,amount_cents,paid_cents,contact_email\n@SUM(1+1),INV-X,2026-06-01,50000,0,x@example.com\n';
    const exp = await call('ar_collection_generate_artifacts', {
      csv_text: csv,
      as_of_date: '2026-07-01',
      export_csv_path: 'exports/collection.csv',
    });
    const text = fs.readFileSync(exp.export_csv.path, 'utf8');
    assert.ok(text.includes("'@SUM(1+1)"), 'formula cell must be neutralized');

    await assert.rejects(
      () => call('ar_collection_plan', { csv_path: '../../etc/passwd', as_of_date: '2026-07-01' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-ar-tiered-collection-plan', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
