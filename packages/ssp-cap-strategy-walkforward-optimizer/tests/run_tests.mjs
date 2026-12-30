#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function makeSineBars(n = 160) {
  const bars = [];
  const t0 = Date.UTC(2025, 0, 1);
  for (let i = 0; i < n; i++) {
    const d = new Date(t0 + i * 86400000).toISOString().slice(0, 10);
    const c = Number((100 + i * 0.25 + Math.sin(i / 6) * 8).toFixed(4));
    bars.push([d, c - 0.5, c, c + 1, c - 1, 1000]);
  }
  return bars;
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-walkforward';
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

  await run('W2C_S56_T1_symbol_path_traversal_on_save_blocked', true, async () => {
    await assert.rejects(
      () => call('optimize_strategy_walkforward', { strategy: 'sma_cross', symbol: '../../tmp/pwn_opt', bars: makeSineBars(160) }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    assert.equal(fs.existsSync('/tmp/pwn_opt-opt.json'), false);
    assert.equal(fs.existsSync('/tmp/pwn_opt-wf.json'), false);
  });

  await run('W2C_S56_T2_non_positive_close_and_nan_bool_rejected', true, async () => {
    const bad1 = makeSineBars(130); bad1[5][2] = 0;
    const bad2 = makeSineBars(130); bad2[5][2] = -5;
    const bad3 = makeSineBars(130); bad3[5][2] = true;
    await assert.rejects(() => call('optimize_strategy_walkforward', { strategy: 'sma_cross', bars: bad1 }), /non-positive|non-numeric/i);
    await assert.rejects(() => call('optimize_strategy_walkforward', { strategy: 'sma_cross', bars: bad2 }), /non-positive|non-numeric/i);
    await assert.rejects(() => call('optimize_strategy_walkforward', { strategy: 'sma_cross', bars: bad3 }), /non-positive|non-numeric/i);
    await assert.rejects(() => call('evaluate_strategy_significance', { bars: bad1 }), /non-positive|invalid/i);
  });

  await run('W2C_S56_T3_empty_json_object_and_too_few_bars', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'empty.json'), '{}', 'utf8');
    await assert.rejects(() => call('evaluate_strategy_significance', { bars_path: 'empty.json' }), /insufficient|empty/i);
    await assert.rejects(() => call('evaluate_strategy_significance', { bars: makeSineBars(3) }), /insufficient/i);
  });

  await run('W2C_S56_T4_deterministic_seeded_walkforward_run', false, async () => {
    const bars = makeSineBars(160);
    const r1 = await call('optimize_strategy_walkforward', { strategy: 'sma_cross', symbol: 'BTC', bars, folds: 3 });
    const r2 = await call('optimize_strategy_walkforward', { strategy: 'sma_cross', symbol: 'BTC', bars, folds: 3 });
    assert.deepEqual(r1.best_params, r2.best_params);
    const s1 = await call('evaluate_strategy_significance', { bars, params: { fast: 5, slow: 20 }, permutations: 60, seed: 42 });
    const s2 = await call('evaluate_strategy_significance', { bars, params: { fast: 5, slow: 20 }, permutations: 60, seed: 42 });
    assert.equal(s1.p_value, s2.p_value);
    assert.ok(s1.p_value >= 0 && s1.p_value <= 1);
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-strategy-walkforward-optimizer', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
