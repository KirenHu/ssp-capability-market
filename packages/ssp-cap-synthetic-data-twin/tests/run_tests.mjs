#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-data-twin';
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

  await run('T14_1_twin_cross_table_fk_hmac_consistency', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'users.csv'), [
      'customer_id,email,api_key,note',
      'USR-1001,alice@corp.com,sk-1234567890abcdef1234567890,=CMD|"calc"!A0',
      'USR-1002,bob@corp.com,sk-abcdef1234567890abcdef1234,normal',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'orders.csv'), [
      'order_id,customer_id,amount',
      'ORD-1,USR-1001,99.50',
      'ORD-2,USR-1002,42.00',
    ].join('\n'), 'utf8');

    const prof = await call('data_twin_profile', { input_path: 'users.csv' });
    assert.equal(prof.ok, true);
    assert.equal(prof.rowCount, 2);

    const uRes = await call('data_twin_synthesize', { input_path: 'users.csv', output_path: 'out/users_twin.csv' });
    const oRes = await call('data_twin_synthesize', { input_path: 'orders.csv', output_path: 'out/orders_twin.csv' });
    assert.equal(uRes.ok, true);
    assert.equal(oRes.ok, true);

    const uCsv = fs.readFileSync(sandbox.resolve('out/users_twin.csv'), 'utf8');
    const oCsv = fs.readFileSync(sandbox.resolve('out/orders_twin.csv'), 'utf8');
    assert.ok(!uCsv.includes('alice@corp.com'), 'Raw email must be redacted');
    assert.ok(!uCsv.includes('sk-1234567890abcdef'), 'Raw API secret must be redacted');
    assert.ok(uCsv.includes("'=CMD") || !uCsv.includes(',=CMD'), 'CSV formula neutralized');

    const uRow1Fk = uCsv.trim().split('\n')[1].split(',')[0];
    const oRow1Fk = oCsv.trim().split('\n')[1].split(',')[1];
    assert.equal(uRow1Fk, oRow1Fk, 'Cross-table foreign key pseudonym must match identically');
    assert.ok(uRow1Fk.startsWith('USR-'), 'Format prefix USR- preserved');
  });

  await run('T14_2_twin_empty_and_malformed_jsonl', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'empty.csv'), '', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'broken.jsonl'), '{"id":1}\n{invalid json\n', 'utf8');
    const r1 = await call('data_twin_synthesize', { input_path: 'empty.csv', output_path: 'out/empty_out.csv' });
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'empty_dataset');
    assert.equal(fs.existsSync(sandbox.resolve('out/empty_out.csv')), false);

    const r2 = await call('data_twin_synthesize', { input_path: 'broken.jsonl', output_path: 'out/broken_out.jsonl' });
    assert.equal(r2.ok, false);
    assert.equal(fs.existsSync(sandbox.resolve('out/broken_out.jsonl')), false);
  });

  await run('T14_3_twin_path_traversal_and_secret_isolation', true, async () => {
    await assert.rejects(
      () => call('data_twin_profile', { input_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('data_twin_synthesize', { input_path: 'users.csv', output_path: '../escaped.csv' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    assert.equal(fs.existsSync(path.join(sandbox.root, '.twin_store', 'hmac.key')), true, 'HMAC key must live strictly inside --data/.twin_store');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-synthetic-data-twin', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
