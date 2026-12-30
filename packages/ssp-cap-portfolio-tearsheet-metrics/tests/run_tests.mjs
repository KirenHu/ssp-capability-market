#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-tearsheet';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });

  const cases = [];
  const run = async (name, dirty, fn) => {
    const t0 = Date.now();
    try { await fn(); cases.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 }); }
    catch (e) { cases.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: e?.message || String(e) }); }
  };

  await run('W2C_S58_T1_save_in_clean_dir_and_symbol_traversal', true, async () => {
    const res = await call('compute_portfolio_tearsheet', {
      returns: [0.01, -0.005, 0.02, 0.015, -0.01],
      symbol: 'CLEAN_FUND',
      save_reports: true,
    });
    assert.ok(res.html_path && fs.existsSync(sandbox.resolve(res.html_path)));
    await assert.rejects(
      () => call('compute_portfolio_tearsheet', { returns: [0.01, 0.02], symbol: '../../tmp/pwn_qs', save_reports: true }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await run('W2C_S58_T2_bankrupt_leveraged_return_below_minus_100pct', true, async () => {
    const res = await call('compute_portfolio_tearsheet', { returns: [0.05, -1.2, 0.01] });
    assert.equal(Number.isFinite(res.metrics.cagr), true);
    assert.equal(res.metrics.cagr, -1);
    assert.equal(Number.isFinite(res.metrics.max_drawdown), true);
  });

  await run('W2C_S58_T3_single_observation_and_zero_variance_returns', true, async () => {
    const r1 = await call('compute_portfolio_tearsheet', { returns: [0.01] });
    assert.equal(r1.metrics.sharpe, 0);
    const r2 = await call('compute_portfolio_tearsheet', { returns: [0, 0, 0, 0] });
    assert.equal(r2.metrics.sharpe, 0);
    assert.equal(r2.metrics.max_drawdown, 0);
  });

  await run('W2C_S58_T4_html_label_xss_escaped', true, async () => {
    const res = await call('compute_portfolio_tearsheet', {
      returns: [0.01, 0.02, -0.01, 0.015],
      symbol: 'XSS_TEST',
      label: 'Fund <script>alert(1)</script>',
      save_html_path: 'out/xss.html',
    });
    const html = fs.readFileSync(sandbox.resolve('out/xss.html'), 'utf8');
    assert.ok(html.includes('&lt;script&gt;'), 'Must HTML-escape <script> in tearsheet');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'Raw <script> tag must not appear');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-portfolio-tearsheet-metrics', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
