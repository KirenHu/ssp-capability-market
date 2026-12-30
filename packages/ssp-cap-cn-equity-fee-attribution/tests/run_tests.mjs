#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-fee-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('T27_1_fee_bse_and_bshare_fail_closed', true, async () => {
    await assert.rejects(
      () => call('cn_equity_fee_calc', { code: '830799', side: 'buy', price: 10, qty: 100 }),
      (e) => e.code === 'E_UNSUPPORTED_PRODUCT'
    );
    await assert.rejects(
      () => call('cn_equity_fee_calc', { code: '900901', side: 'sell', price: 1.5, qty: 100 }),
      (e) => e.code === 'E_UNSUPPORTED_PRODUCT'
    );
  });

  await runCase('T27_2_fee_decimal_half_up_and_stamp_buy_vs_sell', true, async () => {
    const buyA = await call('cn_equity_fee_calc', { code: '600519', side: 'buy', price: 1450.0, qty: 100 });
    const sellA = await call('cn_equity_fee_calc', { code: '600519', side: 'sell', price: 1450.0, qty: 100 });
    assert.equal(buyA.breakdown.stamp, 0, 'A-share buy incurs zero stamp duty');
    assert.equal(sellA.breakdown.stamp, 72.5, 'A-share sell incurs 0.05% stamp duty');

    const sellEtf = await call('cn_equity_fee_calc', { code: '510300', side: 'sell', price: 4.0, qty: 1000 });
    assert.equal(sellEtf.breakdown.stamp, 0, 'ETF sell incurs zero stamp duty');

    const sellCb = await call('cn_equity_fee_calc', { code: '113050', side: 'sell', price: 120.0, qty: 10 });
    assert.equal(sellCb.breakdown.stamp, 0, 'convertible bond sell incurs zero stamp duty');
  });

  await runCase('T27_3_fee_csv_formula_injection_and_gbk_traversal', true, async () => {
    const pyExe = opts.python || process.env.SSP_PYTHON || 'python3';
    const gbkCsv = path.join(sandbox.root, 'broker_gbk.csv');
    const csvStr = '成交日期,证券代码,证券名称,买卖标志,成交价格,成交数量,成交金额,佣金,印花税,过户费,其他费\n' +
      '2026-11-28,600519,=HYPERLINK("http://evil"),卖出,1450.00,100,145000.00,43.50,72.50,1.45,0\n';
    execFileSync(pyExe, ['-c', 'import sys; open(sys.argv[1], "wb").write(sys.argv[2].encode("gbk"))', gbkCsv, csvStr]);

    const res = await call('cn_equity_fee_audit', { settlement_csv: 'broker_gbk.csv', export_path: 'audit_out.csv' });
    assert.equal(res.ok, true);
    assert.equal(res.rows.length, 1);
    const outCsv = fs.readFileSync(path.join(sandbox.root, 'audit_out.csv'), 'utf8');
    assert.ok(outCsv.includes("'=HYPERLINK"), 'exported CSV must neutralize formula-leading security name');

    await assert.rejects(
      () => call('cn_equity_fee_audit', { settlement_csv: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cn-equity-fee-attribution', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
