#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-meta-analysis-statistics
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-meta-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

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

  // T1: Raw OR asymmetric CI not centered on analysis scale rejected
  await runCase('T1_asymmetric_ci_not_centered_on_analysis_scale', true, async () => {
    await assert.rejects(
      () => call('pool_meta_analysis', {
        studies: [
          { label: 'S1', effect: 1.5, ciLow: 0.5, ciHigh: 4.0 },
          { label: 'S2', effect: 0.4, se: 0.1 },
        ],
      }),
      RangeError
    );
  });

  // T2: Zero/negative SE, inverted CI, non-positive OR, |r|>=1
  await runCase('T2_zero_negative_se_and_nonpositive_or', true, async () => {
    await assert.rejects(() => call('convert_effect_size', { conversion: 'se-from-ci', ci_low: 2.0, ci_high: 1.0 }), RangeError);
    await assert.rejects(() => call('convert_effect_size', { conversion: 'or-to-logor', value: 0 }), RangeError);
    await assert.rejects(() => call('convert_effect_size', { conversion: 'r-to-d', value: 1.0 }), RangeError);
    await assert.rejects(() => call('pool_meta_analysis', { studies: [{ label: 'A', effect: 0.5, se: 0 }, { label: 'B', effect: 0.5, se: 0.1 }] }), RangeError);
    const ok = await call('convert_effect_size', { conversion: 'or-to-logor', value: Math.E });
    assert.ok(Math.abs(ok.value - 1.0) < 1e-12);
  });

  // T3: k=1 rejected, identical studies zero heterogeneity (Q=0, I2=0, tau2=0), Egger k=9 vs k=10 gate
  await runCase('T3_k1_and_k9_vs_k10_egger_and_zero_heterogeneity', true, async () => {
    await assert.rejects(() => call('pool_meta_analysis', { studies: [{ label: 'OnlyOne', effect: 0.5, se: 0.1 }] }), RangeError);

    const identical = await call('pool_meta_analysis', {
      studies: [
        { label: 'A', effect: 0.5, se: 0.1 },
        { label: 'B', effect: 0.5, se: 0.1 },
        { label: 'C', effect: 0.5, se: 0.1 },
      ],
    });
    assert.equal(identical.heterogeneity.Q, 0);
    assert.equal(identical.heterogeneity.I2, 0);
    assert.equal(identical.heterogeneity.tau2, 0);

    const mkStudies = (n) => Array.from({ length: n }, (_, i) => ({
      label: `Study_${i + 1}`,
      effect: 0.2 + i * 0.05,
      se: 0.1 + (i % 3) * 0.04,
    }));
    const r9 = await call('pool_meta_analysis', { studies: mkStudies(9) });
    assert.equal(r9.egger, null, 'Egger must be omitted for k < 10');
    const r10 = await call('pool_meta_analysis', { studies: mkStudies(10) });
    assert.ok(r10.egger && Number.isFinite(r10.egger.p ?? r10.egger.pValue), 'Egger must be computed for k >= 10');
  });

  // T4: R script code-injection escaping + path traversal rejection
  await runCase('T4_r_script_injection_and_path_traversal', true, async () => {
    const res = await call('pool_meta_analysis', {
      studies: [
        { label: 'x"); system("id")#', effect: 0.3, se: 0.1 },
        { label: 'CleanStudy', effect: 0.5, se: 0.15 },
      ],
      export_r_script: true,
      out_path: 'out/forest.R',
    });
    assert.ok(res.r_script.includes('\\"'));
    assert.ok(res.r_script.includes('ssp-cap-meta-analysis-statistics'));
    assert.ok(fs.existsSync(sandbox.resolve('out/forest.R')));

    await assert.rejects(
      () => call('pool_meta_analysis', {
        studies: [{ label: 'A', effect: 0.2, se: 0.1 }, { label: 'B', effect: 0.4, se: 0.1 }],
        out_path: '../../tmp/pwn.R',
      }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-meta-analysis-statistics',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
