#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function makeBars(n = 30) {
  const out = [];
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < n; i++) {
    const c = 100 + i * 0.5;
    out.push({ time: new Date(t0 + i * 86400000).toISOString(), open: c - 0.5, high: c + 2, low: c - 2, close: c, volume: 1000 });
  }
  return out;
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-backtest';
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

  await run('W2C_S54_T1_null_costs_and_zero_trades_no_crash', true, async () => {
    const res = await call('audit_backtest_integrity', {
      artifact: { strategy: 'demo', costs: null, trades: [] },
      bars: makeBars(30),
    });
    assert.ok(typeof res.verdict === 'string');
    assert.ok(!res.report_markdown.includes('NaN'), 'Report must not emit NaN on zero trades');
  });

  await run('W2C_S54_T2_zero_close_and_inverted_ohlc_bars_rejected', true, async () => {
    const res = await call('audit_backtest_integrity', {
      artifact: {
        strategy: 'demo',
        trades: [{ entryTime: '2026-01-01T00:00:00Z', exitTime: '2026-01-02T00:00:00Z', side: 'long', entryPrice: 10, exitPrice: 11 }],
      },
      bars: [
        { time: '2026-01-01T00:00:00Z', open: 10, high: 8, low: 12, close: 0, volume: 100 },
        { time: '2026-01-02T00:00:00Z', open: 10, high: 12, low: 9, close: 11, volume: 100 },
        { time: '2026-01-03T00:00:00Z', open: 11, high: 13, low: 10, close: 12, volume: 100 },
      ],
    });
    assert.equal(res.checks['fill-validation'].status, 'error');
    assert.ok(!JSON.stringify(res).includes('Infinity'));
  });

  await run('W2C_S54_T3_impossible_fill_price_outside_bar_range', true, async () => {
    const bars = [
      { time: '2026-01-01T00:00:00Z', open: 101, high: 105, low: 100, close: 104, volume: 100 },
      { time: '2026-01-02T00:00:00Z', open: 104, high: 108, low: 102, close: 106, volume: 100 },
      { time: '2026-01-03T00:00:00Z', open: 106, high: 109, low: 104, close: 107, volume: 100 },
    ];
    const res = await call('audit_backtest_integrity', {
      artifact: {
        strategy: 'impossible',
        trades: [{ entryTime: '2026-01-01T00:00:00Z', exitTime: '2026-01-02T00:00:00Z', side: 'long', entryPrice: 95, exitPrice: 105 }],
      },
      bars,
    });
    assert.equal(res.checks['fill-validation'].status, 'error');
    assert.ok(res.fill_validation.issues.some((i) => i.kind === 'impossible-entry-fill' && i.tradeIndex === 0));
  });

  await run('W2C_S54_T4_lookahead_shift_negative_detected', true, async () => {
    const res = await call('lint_strategy_lookahead', {
      source_code: "signal = df['close'].shift(-1) > df['close']\n",
    });
    assert.equal(res.passed, false);
    assert.ok(res.findings.length >= 1);
    await assert.rejects(() => call('audit_backtest_integrity', { artifact_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-backtest-integrity-auditor', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
