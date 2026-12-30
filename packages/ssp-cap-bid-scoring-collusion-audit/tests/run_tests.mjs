#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-bid-test-'));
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

  await runCase('W2C_S49_T1_whitespace_author_metadata_no_false_positive', true, async () => {
    const res = await call('screen_bid_collusion_signals', {
      bids: [
        { bidderId: 'B1', price: 100000, authorMetadata: '   ' },
        { bidderId: 'B2', price: 150000, authorMetadata: '\t ' },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal(res.signal_count, 0, 'whitespace-only authorMetadata must NOT trigger collusion false positive');
  });

  await runCase('W2C_S49_T2_zero_nan_price_and_duplicate_bidder_id', true, async () => {
    const res = await call('screen_bid_collusion_signals', {
      bids: [
        { bidderId: 'B1', price: 0, lineItemPrices: [0, 100, 200], authorMetadata: 'SameUser' },
        { bidderId: 'B1', price: 100000, lineItemPrices: [100, 200, 300], authorMetadata: 'SameUser' },
        { bidderId: 'B2', price: null, lineItemPrices: [NaN, 200, 300], authorMetadata: '' },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal(res.signal_count, 0, 'duplicate bidderId self-pair and 0/NaN/null prices must NOT emit false signals');

    // Positive control: distinct bidders with shared real author & constant ratio DO trigger!
    const pos = await call('screen_bid_collusion_signals', {
      bids: [
        { bidderId: 'B1', lineItemPrices: [100, 200, 300], authorMetadata: 'Alice-PC' },
        { bidderId: 'B2', lineItemPrices: [105, 210, 315], authorMetadata: 'Alice-PC' },
      ],
    });
    assert.ok(pos.signals.some((s) => s.code === 'SHARED_AUTHOR_METADATA'));
    assert.ok(pos.signals.some((s) => s.code === 'CONSTANT_PRICE_RATIO'));
  });

  await runCase('W2C_S49_T3_weight_sum_not_100_detected', true, async () => {
    const matrix = {
      project: '测试招标项目',
      method: '综合评估法',
      expectedWeightSum: 100,
      rows: [
        { 序号: '1', 评审因素: '价格', 评审类别: '价格', 分值: '35', 权重: '35%', 投标人A: '30', 评分依据: '第1条' },
        { 序号: '2', 评审因素: '技术', 评审类别: '技术', 分值: '45', 权重: '45%', 投标人A: '40', 评分依据: '第2条' },
        { 序号: '3', 评审因素: '商务', 评审类别: '商务', 分值: '25', 权重: '25%', 投标人A: '20', 评分依据: '第3条' },
      ],
    };
    const res = await call('audit_bid_scoring_matrix', { material_text: JSON.stringify(matrix) });
    assert.equal(res.ok, true);
    assert.ok(res.weight_findings.some((f) => f.ruleId === 'TM-WEIGHT-SUM'), 'weight sum 105% != 100% must be flagged');
  });

  await runCase('W2C_S49_T4_material_path_traversal_blocked', true, async () => {
    await assert.rejects(
      () => call('audit_bid_scoring_matrix', { material_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-bid-scoring-collusion-audit', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
