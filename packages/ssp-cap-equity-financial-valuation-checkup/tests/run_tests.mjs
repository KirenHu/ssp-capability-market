#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function makeValidFinancialJson(overrides = {}) {
  return {
    code: '600519.SH',
    name: '测试白酒股份',
    industry: '白酒',
    source: 'Offline Fixture',
    unit: 'yuan',
    income: [
      { report_date: '2025-12-31', revenue: 150000000000, operate_cost: 12000000000, net_profit: 80000000000, deduct_net_profit: 79000000000, sale_expense: 5000000000, manage_expense: 8000000000, finance_expense: -1000000000 },
      { report_date: '2024-12-31', revenue: 130000000000, operate_cost: 11000000000, net_profit: 70000000000, deduct_net_profit: 69000000000, sale_expense: 4500000000, manage_expense: 7500000000, finance_expense: -900000000 },
    ],
    balance: [
      { report_date: '2025-12-31', total_assets: 300000000000, total_liab: 60000000000, total_equity: 240000000000, monetary: 160000000000, accounts_rece: 200000000, inventory: 45000000000, current_ratio: 4.5 },
      { report_date: '2024-12-31', total_assets: 270000000000, total_liab: 55000000000, total_equity: 215000000000, monetary: 145000000000, accounts_rece: 180000000, inventory: 40000000000, current_ratio: 4.3 },
    ],
    cashflow: [
      { report_date: '2025-12-31', cfo: 85000000000, net_invest: -5000000000, net_finance: -40000000000 },
      { report_date: '2024-12-31', cfo: 74000000000, net_invest: -4000000000, net_finance: -35000000000 },
    ],
    ...overrides,
  };
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-eq-test-'));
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

  await runCase('T30_1_ashare_code_field_path_traversal_write', true, async () => {
    const evilJson = makeValidFinancialJson({ code: '../../escaped_report' });
    fs.writeFileSync(path.join(sandbox.root, 'evil_code.json'), JSON.stringify(evilJson));
    const res = await call('equity_financial_checkup', {
      data_path: 'evil_code.json',
      out_dir: 'sub/reports',
      emit_html: true,
    });
    assert.equal(res.ok, true);
    assert.ok(res.json_path.startsWith('sub/reports/'), `report must remain inside out_dir, got ${res.json_path}`);
    assert.equal(fs.existsSync(path.join(sandbox.root, 'escaped_report_20251231.json')), false, 'must NOT write to parent dir');
  });

  await runCase('T30_2_ashare_missing_required_fields_fail_closed', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'incomplete.json'), JSON.stringify({ code: '600519.SH', name: 'Bad' }));
    await assert.rejects(() => call('equity_financial_checkup', { data_path: 'incomplete.json', out_dir: 'reports' }));

    fs.writeFileSync(path.join(sandbox.root, 'ohlcv_only.csv'), 'date,open,close,vol\n2025-01-02,10,11,1000\n');
    await assert.rejects(
      () => call('equity_valuation_to_contract', { in_csv_path: 'ohlcv_only.csv', code: '600519.SH', name: 'Test', out_json_path: 'val.json' })
    );
  });

  await runCase('T30_3_ashare_html_xss_escape_and_path_traversal', true, async () => {
    const xssJson = makeValidFinancialJson({ code: '600519.SH', name: '<script>alert(1)</script>' });
    fs.writeFileSync(path.join(sandbox.root, 'xss.json'), JSON.stringify(xssJson));
    const res = await call('equity_financial_checkup', { data_path: 'xss.json', out_dir: 'xss_reports', emit_html: true });
    assert.equal(res.ok, true);
    const html = fs.readFileSync(path.join(sandbox.root, res.html_path), 'utf8');
    assert.equal(html.includes('<script>alert(1)</script>'), false, 'raw script tag must be HTML-escaped');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    await assert.rejects(
      () => call('equity_financial_checkup', { data_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-equity-financial-valuation-checkup', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
