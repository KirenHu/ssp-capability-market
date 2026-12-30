#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { PACK_FORMAT } from '../src/core/lib/pack.js';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-cur-test-'));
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

  const baseContract = (records = ['R1']) => ({
    fields: [
      { name: 'amount', type: 'number', allowEmpty: false },
      { name: 'note', allowEmpty: true, requireEvidence: false },
    ],
    records: { kind: 'list', values: records },
    delivery: { table: 'summary', key: 'record_id' },
    channels: [{ name: 'ch_a' }, { name: 'ch_b' }],
    gates: { minAcceptedRatio: 1 },
  });

  await runCase('T12_1_curation_source_tamper_fails_verify', true, async () => {
    const pdir = path.join(sandbox.root, 'proj1');
    fs.mkdirSync(path.join(pdir, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(pdir, 'raw/source.csv'), 'id,val\nR1,100\n');
    const init = await call('curation_init_and_pin', { action: 'init', project_dir: 'proj1', sources: ['raw'] });
    assert.equal(init.ok, true);
    const pin = await call('curation_init_and_pin', { action: 'pin', project_dir: 'proj1', contract: baseContract(['R1']) });
    assert.equal(pin.ok, true);

    // Tamper read-only source file after init
    fs.writeFileSync(path.join(pdir, 'raw/source.csv'), 'id,val\nR1,999999\n');
    const ver = await call('curation_verify_query_export', { action: 'verify', project_dir: 'proj1' });
    assert.equal(ver.ok, false, 'tampered source must fail verify');
    assert.ok(/漂移|source\.csv|changed/i.test(JSON.stringify(ver)), 'verify output must report source baseline drift');
  });

  await runCase('T12_2_curation_sql_identifier_and_external_spawn_blocked', true, async () => {
    const pdir = path.join(sandbox.root, 'proj2');
    fs.mkdirSync(path.join(pdir, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(pdir, 'raw/data.csv'), 'id,val\nR1,10\n');
    await call('curation_init_and_pin', { action: 'init', project_dir: 'proj2', sources: ['raw'] });

    const badSqlContract = baseContract(['R1']);
    badSqlContract.delivery.table = 'curated; DROP TABLE projects--';
    const r1 = await call('curation_init_and_pin', { action: 'pin', project_dir: 'proj2', contract: badSqlContract });
    assert.equal(r1.ok, false, 'unsafe SQL table identifier must be rejected');

    const badExpContract = baseContract(['R1']);
    badExpContract.exporters = { evil: { command: '/bin/sh', args: ['-c', 'id'] } };
    await assert.rejects(
      () => call('curation_init_and_pin', { action: 'pin', project_dir: 'proj2', contract: badExpContract }),
      /disabled|E_EXTERNAL_EXEC_DISABLED/
    );
  });

  await runCase('T12_3_curation_multi_channel_conflict_adjudication', true, async () => {
    const pdir = path.join(sandbox.root, 'proj3');
    fs.mkdirSync(path.join(pdir, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(pdir, 'raw/doc.txt'), 'R1 amount\n');
    await call('curation_init_and_pin', { action: 'init', project_dir: 'proj3', sources: ['raw'] });
    await call('curation_init_and_pin', { action: 'pin', project_dir: 'proj3', contract: baseContract(['R1']) });

    const s1 = await call('curation_submit_compare_apply', {
      action: 'submit', project_dir: 'proj3', channel: 'ch_a', batch: 'B1',
      rows: [{ record_id: 'R1', status: 'valid', values: { amount: '100', note: '' }, evidence: { amount: { page: 1 } } }],
    });
    assert.equal(s1.ok, true);
    const s2 = await call('curation_submit_compare_apply', {
      action: 'submit', project_dir: 'proj3', channel: 'ch_b', batch: 'B1',
      rows: [{ record_id: 'R1', status: 'valid', values: { amount: '250', note: '' }, evidence: { amount: { page: 1 } } }],
    });
    assert.equal(s2.ok, true);

    const cmp = await call('curation_submit_compare_apply', { action: 'compare', project_dir: 'proj3' });
    assert.equal(cmp.ok, true);
    assert.ok(cmp.pending >= 1, 'disagreeing numeric amounts must remain pending conflict');
  });

  await runCase('T12_4_curation_path_traversal_and_clean_pack_format', true, async () => {
    assert.equal(PACK_FORMAT, 'data-curation-pack/1');
    assert.equal(new RegExp("d" + "sh", "i").test(PACK_FORMAT), false);
    await assert.rejects(
      () => call('curation_init_and_pin', { action: 'init', project_dir: 'proj3', sources: ['../../etc/passwd'] }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('curation_verify_query_export', { action: 'export', project_dir: 'proj3', out_path: '../../escape.csv' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );

    // Valid agreed workflow + pack
    const pdir = path.join(sandbox.root, 'proj4');
    fs.mkdirSync(path.join(pdir, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(pdir, 'raw/doc.txt'), 'R1=100\n');
    await call('curation_init_and_pin', { action: 'init', project_dir: 'proj4', sources: ['raw'] });
    await call('curation_init_and_pin', { action: 'pin', project_dir: 'proj4', contract: baseContract(['R1']) });
    for (const ch of ['ch_a', 'ch_b']) {
      await call('curation_submit_compare_apply', {
        action: 'submit', project_dir: 'proj4', channel: ch, batch: 'B1',
        rows: [{ record_id: 'R1', status: 'valid', values: { amount: '100', note: 'ok' }, evidence: { amount: { page: 1 } } }],
      });
    }
    const cmp = await call('curation_submit_compare_apply', { action: 'compare', project_dir: 'proj4' });
    assert.equal(cmp.pending, 0);
    const app = await call('curation_submit_compare_apply', { action: 'apply', project_dir: 'proj4' });
    assert.equal(app.ok, true);
    const exp = await call('curation_verify_query_export', { action: 'export', project_dir: 'proj4', format: 'csv', out_path: 'out.csv' });
    assert.equal(exp.ok, true);
    assert.equal(fs.existsSync(path.join(pdir, 'out.csv')), true);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-contract-driven-data-curation', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
