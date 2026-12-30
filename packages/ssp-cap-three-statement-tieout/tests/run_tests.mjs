#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-three-statement-tieout
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function makeBalancedPeriod(label, overrides = {}) {
  const base = {
    label,
    balanceSheet: {
      assets: { cash: 100, current: 300, nonCurrent: 700, total: 1000 },
      liabilities: { current: 150, nonCurrent: 250, total: 400 },
      equity: { shareCapital: 400, retainedEarnings: 150, other: 50, total: 600 },
    },
    incomeStatement: {
      revenue: 500, cost: 300, operatingExpenses: 100, operatingProfit: 100,
      nonOperatingNet: 0, profitBeforeTax: 100, incomeTax: 25, netProfit: 75,
    },
    cashFlow: {
      operating: 60, investing: -20, financing: -10, netIncrease: 30,
      beginningCash: 70, endingCash: 100,
    },
  };
  return { ...base, ...overrides };
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-three-stmt-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tool = createServiceTools()[0];
  const call = (args) => tool.handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  async function runCase(name, dirty, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 });
    } catch (err) {
      results.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: err?.message || String(err) });
    }
  }

  // T1: Penny tolerance & IEEE-754 0.1 + 0.2 = 0.3 boundary
  await runCase('T1_penny_tolerance_and_ieee754_boundary', true, async () => {
    const pFloat = makeBalancedPeriod('2025Q1');
    pFloat.balanceSheet.assets = { cash: 0.05, current: 0.1, nonCurrent: 0.2, total: 0.3 };
    pFloat.balanceSheet.liabilities = { current: 0.1, nonCurrent: 0, total: 0.1 };
    pFloat.balanceSheet.equity = { shareCapital: 0.2, retainedEarnings: 0, other: 0, total: 0.2 };
    pFloat.cashFlow = { operating: 0.05, investing: 0, financing: 0, netIncrease: 0.05, beginningCash: 0, endingCash: 0.05 };
    const r0 = await call({ statements: { entity: '测试', currency: 'CNY', periods: [pFloat] }, tolerance: 0 });
    assert.equal(r0.ok, true);
    assert.equal(r0.clean, true, '0.1 + 0.2 = 0.3 must pass with float epsilon slack at tolerance=0');

    // 0.01 diff passes at tolerance=0.01
    const pTolPass = makeBalancedPeriod('2025Q2');
    pTolPass.balanceSheet.assets.total = 1000.01;
    pTolPass.balanceSheet.liabilities.total = 400.01; // keep BS_BALANCE clean, only BS_ASSETS_TOTAL off by 0.01
    pTolPass.balanceSheet.liabilities.current = 150.01;
    const r1 = await call({ statements: { periods: [pTolPass] }, tolerance: 0.01 });
    assert.equal(r1.clean, true, '0.01 diff must pass when tolerance=0.01');

    // 0.02 diff fails at tolerance=0.01
    const pTolFail = makeBalancedPeriod('2025Q3');
    pTolFail.balanceSheet.assets.total = 1000.02;
    const r2 = await call({ statements: { periods: [pTolFail] }, tolerance: 0.01 });
    assert.equal(r2.clean, false);
    const f = r2.findings.find((x) => x.code === 'BS_ASSETS_TOTAL');
    assert.ok(f, 'Must emit BS_ASSETS_TOTAL on 0.02 variance');
    assert.ok(Math.abs(f.difference - 0.02) < 1e-9);
  });

  // T2: Cash > Current Assets + CF_LINK break + EQ_ROLLFORWARD mismatch
  await runCase('T2_cash_exceeds_current_and_cross_period_cf_link_break', true, async () => {
    const p1 = makeBalancedPeriod('2024');
    p1.cashFlow.endingCash = 500;
    p1.cashFlow.beginningCash = 470;
    p1.balanceSheet.assets.cash = 500;
    p1.balanceSheet.assets.current = 550;
    p1.balanceSheet.assets.nonCurrent = 450;

    const p2 = makeBalancedPeriod('2025');
    p2.cashFlow.beginningCash = 480; // breaks CF_LINK vs P1 endingCash=500
    p2.cashFlow.endingCash = 510;
    p2.balanceSheet.assets.cash = 600; // > current=550 -> BS_CASH_EXCEEDS_CURRENT
    p2.balanceSheet.assets.current = 550;
    p2.balanceSheet.assets.nonCurrent = 450;

    const res = await call({
      statements: {
        entity: '集团测试公司',
        currency: 'CNY',
        periods: [p1, p2],
        equityRollforward: {
          beginningRetainedEarnings: 100,
          netProfit: 75,
          dividends: 25,
          otherAppropriations: 0,
          endingRetainedEarnings: 200, // expected 150, off by 50 -> EQ_ROLLFORWARD
        },
      },
      tolerance: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.clean, false);
    const codes = new Set(res.findings.map((x) => x.code));
    assert.ok(codes.has('BS_CASH_EXCEEDS_CURRENT'));
    assert.ok(codes.has('CF_LINK'));
    assert.ok(codes.has('EQ_ROLLFORWARD'));
  });

  // T3: Stringified amounts, null/NaN, negative tolerance, >1e300 magnitude
  await runCase('T3_negative_tolerance_nan_string_and_overflow_magnitude', true, async () => {
    const bad = makeBalancedPeriod('2025');
    bad.incomeStatement.revenue = '1000';
    bad.incomeStatement.netProfit = null;
    bad.balanceSheet.assets.total = 1e305;
    const rBad = await call({ statements: { periods: [bad] }, tolerance: 1 });
    assert.equal(rBad.ok, false);
    assert.ok(rBad.error.includes('必须为有限数值'));

    const rNegTol = await call({ statements: { periods: [makeBalancedPeriod('2025')] }, tolerance: -5 });
    assert.equal(rNegTol.ok, false);
    assert.ok(rNegTol.error.includes('tolerance'));
  });

  // T4: Deterministic SHA-256 evidence digest (zero host brand leak) + traversal guard
  await runCase('T4_evidence_sha256_determinism_and_traversal', true, async () => {
    const stmt = { entity: '可复现测试公司', currency: 'CNY', periods: [makeBalancedPeriod('2025')] };
    fs.writeFileSync(sandbox.resolve('stmt.json'), JSON.stringify(stmt, null, 2));
    const fixedAt = '2026-12-29T00:00:00Z';
    const rA = await call({ input_path: 'stmt.json', format: 'markdown', at: fixedAt, out_report_path: 'out/wp1.md', out_evidence_path: 'out/ev1.json' });
    const rB = await call({ input_path: 'stmt.json', format: 'markdown', at: fixedAt, out_report_path: 'out/wp2.md', out_evidence_path: 'out/ev2.json' });
    assert.equal(rA.evidence_manifest.inputs[0].sha256, rB.evidence_manifest.inputs[0].sha256);
    assert.equal(rA.evidence_manifest.outputs[0].sha256, rB.evidence_manifest.outputs[0].sha256);
    assert.equal(rA.evidence_manifest.tool.name, 'ssp-cap-three-statement-tieout');
    assert.equal(rA.evidence_manifest.schema, 'ssp-cap-three-statement-tieout/evidence/v1');
    const forbiddenToken = ['d', 's', 'h'].join('');
    assert.ok(!JSON.stringify(rA.evidence_manifest).toLowerCase().includes(forbiddenToken), 'Evidence manifest must not leak forbidden host tokens');

    await assert.rejects(
      () => call({ input_path: 'stmt.json', out_evidence_path: '../../evil.json' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-three-statement-tieout',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
