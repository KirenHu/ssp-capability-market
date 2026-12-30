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
  // W2C_S38_T1: net_weight_kg > gross_weight_kg caught even when all 4 docs agree
  await runCase('W2C_S38_T1_net_weight_exceeds_gross_weight_detected', true, async () => {
    const doc = { invoice_no: 'INV-1', gross_weight_kg: 1000, net_weight_kg: 1200, currency: 'USD', amount: 10000, hs_code: '8471300000' };
    const res = await tools.get('crosscheck_import_customs_docs').handler(
      { documents: { invoice: doc, packing_list: doc, bill_of_lading: doc, customs_declaration: doc } },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.pass, false);
    assert.ok(res.physical_weight_violations.length === 4);
    assert.equal(res.physical_weight_violations[0].severity, 'HIGH');
  });

  // W2C_S38_T2: USD vs EUR currency mismatch + truncated 8-digit HS code
  await runCase('W2C_S38_T2_cross_doc_hs_and_currency_mismatch', true, async () => {
    const res = await tools.get('crosscheck_import_customs_docs').handler({
      documents: {
        invoice: { invoice_no: 'INV-2', currency: 'USD', amount: 50000, hs_code: '84713000' },
        packing_list: { invoice_no: 'INV-2', packages: 10 },
        bill_of_lading: { invoice_no: 'INV-2', packages: 10 },
        customs_declaration: { invoice_no: 'INV-2', currency: 'EUR', amount: 50000, hs_code: '84713000' },
      },
    }, { dataDir: sandbox.root, sandbox });
    assert.equal(res.pass, false);
    assert.ok(res.mismatch_fields.includes('currency'));
    assert.ok(res.hs10_findings.length >= 1, 'Must flag 8-digit HS code');
  });

  // W2C_S38_T3: missing bill_of_lading + blank/null elements handled cleanly
  await runCase('W2C_S38_T3_missing_optional_doc_and_blank_elements', true, async () => {
    const res = await tools.get('crosscheck_import_customs_docs').handler({
      documents: {
        invoice: { invoice_no: 'INV-3', amount: 1000, currency: 'USD' },
        packing_list: { invoice_no: 'INV-3', packages: 1 },
        customs_declaration: { invoice_no: 'INV-3', amount: 1000, currency: 'USD' },
      },
    }, { dataDir: sandbox.root, sandbox });
    assert.ok(res.missing_documents.includes('bill_of_lading'));
    const elemRes = await tools.get('validate_customs_declaration_elements').handler(
      { items: [{ hs_code: '   ', brand: null }] },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(elemRes.all_valid, false);
    assert.equal(elemRes.items[0].hs10_valid, false);
    assert.ok(elemRes.items[0].missing_line_fields.includes('brand'));
  });

  // W2C_S38_T4: pre-existing export symlink escape & doc_set_path traversal blocked
  await runCase('W2C_S38_T4_export_symlink_escape_blocked', true, async () => {
    await assert.rejects(
      () => tools.get('crosscheck_import_customs_docs').handler({ doc_set_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const outDir = path.join(sandbox.root, 'out_sym');
    fs.mkdirSync(outDir, { recursive: true });
    const linkFile = path.join(outDir, 'customs_crosscheck.csv');
    fs.rmSync(linkFile, { force: true });
    fs.symlinkSync('/tmp/outside_customs.csv', linkFile);
    const doc = { invoice_no: 'INV-4', gross_weight_kg: 100, net_weight_kg: 90, currency: 'USD', amount: 1000, hs_code: '8471300000' };
    await assert.rejects(
      () => tools.get('crosscheck_import_customs_docs').handler(
        { documents: { invoice: doc, packing_list: doc, bill_of_lading: doc, customs_declaration: doc }, export_dir: 'out_sym' },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-import-customs-doc-crosscheck', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
