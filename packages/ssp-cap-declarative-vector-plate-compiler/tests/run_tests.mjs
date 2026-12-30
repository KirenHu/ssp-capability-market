#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-plate-test-'));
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

  await runCase('W2C_S40_T1_svg_xss_script_injection_in_title_escaped', true, async () => {
    const res = await call('compile_vector_plate', {
      spec: {
        kind: 'flow',
        title: '<script>alert(1)</script>',
        layout: 'linear',
        direction: 'LR',
        nodes: ['A | A" onload="evil()', 'B | Safe Node'],
        edges: ['A -> B'],
      },
    });
    assert.equal(res.ok, true);
    assert.ok(res.svg.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.equal(res.svg.includes('<script>'), false);
    const audit = await call('audit_svg_safety', { svg_text: res.svg });
    assert.equal(audit.safe, true);
  });

  await runCase('W2C_S40_T2_nan_infinity_chart_series_rejected', true, async () => {
    await assert.rejects(
      () => call('compile_vector_plate', {
        spec: { kind: 'chart', chartType: 'bar', title: 'Bad Values', xLabels: ['Q1', 'Q2', 'Q3', 'Q4'], series: [{ name: 'S1', values: [10, null, 'NaN', Infinity] }] },
      }),
      /PLATES_INVALID_SPEC|Non-finite/
    );
    await assert.rejects(
      () => call('compile_vector_plate', {
        spec: { kind: 'chart', chartType: 'bar', title: 'Empty Series', xLabels: ['Q1'], series: [] },
      }),
      /PLATES_INVALID_SPEC|non-empty/
    );
  });

  await runCase('W2C_S40_T3_cyclic_flow_graph_and_unknown_edge_ref', true, async () => {
    const cyc = await call('compile_vector_plate', {
      spec: {
        kind: 'flow',
        title: 'Cycle Test',
        layout: 'cycle',
        direction: 'LR',
        nodes: ['A | Start', 'B | Process', 'C | Loop'],
        edges: ['A -> B', 'B -> C', 'C -> A'],
      },
    });
    assert.equal(cyc.ok, true);
    assert.ok(cyc.svg.includes('<svg'));

    await assert.rejects(
      () => call('compile_vector_plate', {
        spec: {
          kind: 'flow',
          title: 'Dangling Edge',
          layout: 'linear',
          direction: 'LR',
          nodes: ['A | Start', 'B | End'],
          edges: ['B -> MISSING_NODE'],
        },
      }),
      /PLATES_INVALID_SPEC|unknown|not found|MISSING_NODE/i
    );
  });

  await runCase('W2C_S40_T4_export_path_traversal_and_no_host_dir', true, async () => {
    const validSpec = {
      kind: 'chart',
      chartType: 'bar',
      title: 'Revenue',
      xLabels: ['Q1', 'Q2'],
      series: ['Sales: 100, 150'],
    };
    await assert.rejects(
      () => call('compile_vector_plate', { spec: validSpec, out_svg_path: '../../escape.svg' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const ok = await call('compile_vector_plate', { spec: validSpec, out_svg_path: 'charts/rev.svg' });
    assert.equal(ok.ok, true);
    assert.equal(fs.existsSync(path.join(sandbox.root, 'charts/rev.svg')), true);
    assert.equal(fs.existsSync(path.join(sandbox.root, '.' + 'd' + 'sh')), false);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-declarative-vector-plate-compiler', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
