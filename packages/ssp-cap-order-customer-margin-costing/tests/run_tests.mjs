#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { parseMoney } from '../src/core/money.js';
import { daysBetween } from '../src/core/dates.js';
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
  // T32_1: critical parseMoney double-negation & empty parens/currency regression
  await runCase('T32_1_margin_double_negation_and_empty_parens', true, async () => {
    assert.equal(parseMoney('(1,000)元'), -1000);
    assert.equal(parseMoney('(-1,000)'), -1000, '(-1,000) MUST NOT double-negate to +1000');
    assert.equal(parseMoney('-(1,000)'), -1000);
    assert.ok(Number.isNaN(parseMoney('()')), '() MUST return NaN, never 0');
    assert.ok(Number.isNaN(parseMoney('¥')), '¥ MUST return NaN, never 0');
    assert.equal(parseMoney('3.2万'), 32000);
    assert.ok(Number.isNaN(parseMoney('100abc')), '100abc MUST return NaN');
  });

  // T32_2: invalid date in daysBetween returns NaN + zero-revenue order has finite JSON
  await runCase('T32_2_margin_invalid_date_and_zero_revenue_order', true, async () => {
    assert.ok(Number.isNaN(daysBetween('not-a-date', '2026-01-01')), 'Invalid date must return NaN, not 0');
    fs.writeFileSync(path.join(sandbox.root, 'orders.csv'), '订单号,客户,收入,产品,日期\nORD-001,客户A,0,零件X,not-a-date\nORD-002,客户B,10000,零件Y,2026-05-01\n', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'materials.csv'), '订单号,材料,金额\nORD-001,钢材,500\nORD-002,铝材,4000\n', 'utf8');
    const imp = await tools.get('margin_import_tables').handler(
      { orders_csv: 'orders.csv', materials_csv: 'materials.csv' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(imp.store_stats.orders, 2);
    const rep = await tools.get('margin_compute_report').handler(
      { target_margin_pct: 20, order_id: 'ORD-001' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(rep.selected_order.revenue, 0);
    assert.equal(rep.selected_order.profit, -500);
    assert.equal(rep.selected_order.marginRate, null);
    assert.ok(!JSON.stringify(rep).includes('NaN'));
  });

  // T32_3: path traversal & ~/secret.csv rejected; writes strictly inside --data
  await runCase('T32_3_margin_path_traversal_and_homedir_isolation', true, async () => {
    await assert.rejects(
      () => tools.get('margin_import_tables').handler({ orders_csv: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.get('margin_import_tables').handler({ orders_csv: '~/secret.csv' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    assert.ok(fs.existsSync(path.join(sandbox.root, 'margin_store/margin.json')));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-order-customer-margin-costing', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
