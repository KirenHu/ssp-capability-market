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
  // T13_1: conservative type inference
  await runCase('T13_1_tabstore_conservative_type_inference', true, async () => {
    const csvPath = path.join(sandbox.root, 'dirty.csv');
    fs.writeFileSync(csvPath, 'zip,amt,dt,mixed,val\n00701,"1,234",2026-02-31,10,5\n00802,"2,500",2026-02-30,N/A,15\n', 'utf8');
    const ing = await tools.get('tabular_store_ingest').handler(
      { table: 'dirty_tbl', source_path: 'dirty.csv', overwrite: true },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(ing.tool, 'json_tabular_store');
    const byName = new Map(ing.fields.map((f) => [f.name, f.type]));
    assert.equal(byName.get('zip'), 'string');
    assert.equal(byName.get('amt'), 'string');
    assert.equal(byName.get('dt'), 'string');
    assert.equal(byName.get('mixed'), 'mixed');
    const q = await tools.get('tabular_store_query').handler(
      { action: 'query', table: 'dirty_tbl', where: { mixed: { op: '>', value: 5 } } },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(q.rows.length, 0);
    assert.ok(q.skippedRows >= 2);
  });

  // T13_2: unsupported op and string sum rejected, empty aggregate returns null not 0
  await runCase('T13_2_tabstore_unsupported_op_and_string_sum_reject', true, async () => {
    await assert.rejects(
      () => tools.get('tabular_store_query').handler(
        { action: 'query', table: 'dirty_tbl', where: { zip: { op: '$where', value: '1==1' } } },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err.code === 'unsupported_op'
    );
    await assert.rejects(
      () => tools.get('tabular_store_query').handler(
        { action: 'aggregate', table: 'dirty_tbl', metrics: [{ op: 'sum', field: 'zip' }] },
        { dataDir: sandbox.root, sandbox }
      )
    );
    const emptyAgg = await tools.get('tabular_store_query').handler(
      { action: 'aggregate', table: 'dirty_tbl', where: { val: { op: '>', value: 99999 } }, metrics: [{ op: 'sum', field: 'val' }] },
      { dataDir: sandbox.root, sandbox }
    );
    const firstMetricKey = Object.keys(emptyAgg.groups[0].metrics)[0];
    assert.equal(emptyAgg.groups[0].metrics[firstMetricKey].value, null);
    assert.equal(emptyAgg.groups[0].metrics[firstMetricKey].n, 0);
  });

  // T13_3: table name traversal rejected + CSV formula neutralization + zero host leaks
  await runCase('T13_3_tabstore_table_name_traversal_and_csv_formula', true, async () => {
    await assert.rejects(
      () => tools.get('tabular_store_ingest').handler(
        { table: '../escape', source_path: 'dirty.csv' },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err.code === 'invalid_table_name'
    );
    await assert.rejects(
      () => tools.get('tabular_store_ingest').handler(
        { table: 'ok_tbl', source_path: '../../etc/passwd' },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const fCsv = path.join(sandbox.root, 'formula.csv');
    fs.writeFileSync(fCsv, 'id,label,delta\n1,"=HYPERLINK(""http://evil"",""click"")",-12.5\n', 'utf8');
    await tools.get('tabular_store_ingest').handler(
      { table: 'formula_tbl', source_path: 'formula.csv', overwrite: true },
      { dataDir: sandbox.root, sandbox }
    );
    const exp = await tools.get('tabular_store_join_and_export').handler(
      { action: 'export', table: 'formula_tbl', format: 'csv', out_path: 'out/safe.csv' },
      { dataDir: sandbox.root, sandbox }
    );
    const exported = fs.readFileSync(path.join(sandbox.root, 'out/safe.csv'), 'utf8');
    assert.ok(exported.includes("'=HYPERLINK("), 'Must neutralize formula prefix');
    assert.ok(exported.includes(',-12.5'), 'Must preserve legitimate negative number');
    assert.ok(!new RegExp(['d','s','h','[_-]nocode'].join(''), 'i').test(JSON.stringify(exp)));
  });

  // Happy path: join two tables
  await runCase('happy_path_join_tables', false, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'u.csv'), 'id,name\n1,Alice\n2,Bob\n');
    fs.writeFileSync(path.join(sandbox.root, 'o.csv'), 'oid,uid,amount\n10,1,100\n11,1,200\n');
    await tools.get('tabular_store_ingest').handler({ table: 'users', source_path: 'u.csv', overwrite: true }, { dataDir: sandbox.root, sandbox });
    await tools.get('tabular_store_ingest').handler({ table: 'orders', source_path: 'o.csv', overwrite: true }, { dataDir: sandbox.root, sandbox });
    const j = await tools.get('tabular_store_join_and_export').handler(
      { action: 'join', left_table: 'users', right_table: 'orders', left_on: 'id', right_on: 'uid', how: 'left' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(j.rows.length, 3);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-json-tabular-store', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
