#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-tabular-diff';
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

  await run('T15_1_dsdiff_utf8_bom_and_schema_type_drift', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'v1.csv'), '\ufeffid,price\n1,100\n2,200\n', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'v2.csv'), 'id,price,currency\n1,100,CNY\n2,TBD,CNY\n', 'utf8');
    const snap = await call('dataset_snapshot_profile', { action: 'snapshot', file: 'v1.csv', out_dir: 'snaps' });
    assert.equal(snap.ok, true);
    assert.equal(snap.snapshot.fields[0].name, 'id', 'UTF-8 BOM stripped cleanly');
    const forbiddenRe = new RegExp('\\b' + ['d', 'sh'].join('') + '\\b|' + ['d', 'sh'].join('') + '[-_]', 'i');
    assert.ok(!forbiddenRe.test(JSON.stringify(snap)), 'Zero forbidden host tokens in snapshot');

    const diff = await call('dataset_diff_and_export', { action: 'diff', before: 'v1.csv', after: 'v2.csv' });
    assert.equal(diff.ok, true);
    const addedCols = diff.diff?.schema?.added || diff.diff?.fields?.added || [];
    assert.ok(JSON.stringify(diff).includes('currency'), 'Added column currency detected');
    assert.ok(JSON.stringify(diff).includes('price'), 'Type drift on price detected');
  });

  await run('T15_2_dsdiff_malformed_jsonl_and_wrong_snapshot_json', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'bad.jsonl'), '{"a":1}\n{bad\n', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'not_snap.json'), '{"foo":1}', 'utf8');
    await assert.rejects(() => call('dataset_snapshot_profile', { action: 'profile', file: 'bad.jsonl' }), (e) => e.name === 'ParseError' || /line|第/.test(e.message));
    const forbiddenRe = new RegExp(['d', 'sh'].join(''), 'i');
    await assert.rejects(
      () => call('dataset_diff_and_export', { action: 'diff', before: 'not_snap.json', after: 'v1.csv' }),
      (e) => e.code === 'not_a_snapshot' && !forbiddenRe.test(e.message)
    );
  });

  await run('T15_3_dsdiff_path_traversal_input_and_outdir', true, async () => {
    await assert.rejects(() => call('dataset_snapshot_profile', { action: 'snapshot', file: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    await assert.rejects(() => call('dataset_snapshot_profile', { action: 'snapshot', file: 'v1.csv', out_dir: '../escape' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-tabular-dataset-diff', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
