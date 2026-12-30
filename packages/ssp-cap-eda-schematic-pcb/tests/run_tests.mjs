#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-eda-schematic-pcb
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import * as eng from '../src/core/dist/engine/index.js';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-eda-tests';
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

  // T1: Combinational feedback oscillation loop (NOT gate output wired back to its own input)
  await runCase('T1_combinational_feedback_oscillation_loop', true, async () => {
    let d = eng.createDesign({ title: 'RingOsc' });
    d = eng.addPart(d, { symbol: 'NOT', ref: 'U1', at: { x: 100, y: 100 } }).design;
    d = eng.connectPins(d, { ref: 'U1', pin: 'Q' }, { ref: 'U1', pin: 'D' }).design;
    const sim = await call('simulate_digital_circuit', {
      mode: 'combinational',
      design_json: eng.serializeDesign(d),
    });
    assert.equal(sim.ok, true);
    assert.equal(sim.result.converged, false, 'Odd-inverter feedback loop must terminate cleanly with converged=false');
    assert.ok(sim.result.iterations >= eng.DEFAULT_MAX_ITERATIONS || sim.result.iterations > 0);
  });

  // T2: Shorted drivers contention (-> X) & floating input ERC
  await runCase('T2_floating_input_and_shorted_drivers_erc', true, async () => {
    let d = eng.createDesign({ title: 'ContentionTest' });
    d = eng.addPart(d, { symbol: 'PWR_VCC', ref: 'P1', at: { x: 100, y: 100 } }).design;
    d = eng.addPart(d, { symbol: 'PWR_GND', ref: 'G1', at: { x: 200, y: 100 } }).design;
    d = eng.addPart(d, { symbol: 'AND_2', ref: 'U1', at: { x: 300, y: 100 } }).design;
    d = eng.connectPins(d, { ref: 'P1', pin: '1' }, { ref: 'G1', pin: '1' }).design;

    const ercRes = await call('schematic_build_and_verify', { action: 'check_erc', design_json: eng.serializeDesign(d) });
    assert.equal(ercRes.ok, true);
    assert.ok(ercRes.erc.issues.length > 0, 'ERC must flag shorted power/ground and floating logic inputs');

    // 4-value logic contention: resolve(['1', '0']) -> { level: 'X', contention: true }
    const contended = eng.resolve(['1', '0']);
    assert.equal(contended.level, 'X');
    assert.equal(contended.contention, true);

    // Also verify PCB pipeline works cleanly
    const pcbRes = await call('pcb_layout_route_drc', { action: 'render_svg', design_json: eng.serializeDesign(d), out_path: 'out/pcb.svg' });
    assert.equal(pcbRes.ok, true);
    assert.ok(pcbRes.svg.includes('<svg'));
  });

  // T3: Malformed JSON, unknown symbol, and SVG XSS escaping
  await runCase('T3_malformed_json_and_unknown_symbol_svg_xss', true, async () => {
    await assert.rejects(
      () => call('schematic_build_and_verify', { action: 'check_erc', design_json: '{"version": 1, "parts": [' }),
      Error
    );
    let d = eng.createDesign({ title: 'XSS<script>alert(1)</script>' });
    d = eng.addPart(d, { symbol: 'R', ref: 'R1', value: '<script>alert(1)</script>&"', at: { x: 100, y: 100 } }).design;
    const svgRes = await call('schematic_build_and_verify', {
      action: 'render_svg',
      design_json: eng.serializeDesign(d),
      out_path: 'out/xss_safe.svg',
    });
    assert.equal(svgRes.ok, true);
    assert.ok(!svgRes.svg.includes('<script>'), 'SVG must escape <script>');
    assert.ok(svgRes.svg.includes('&lt;script&gt;'));
  });

  // T4: Excessive clock cycles rejected + path traversal rejected
  await runCase('T4_excessive_clock_cycles_and_traversal', true, async () => {
    const d = eng.createDesign({ title: 'CapTest' });
    await assert.rejects(
      () => call('simulate_digital_circuit', { mode: 'clocked', design_json: eng.serializeDesign(d), cycles: 1000000 }),
      /cycles must be/i
    );
    await assert.rejects(
      () => call('schematic_build_and_verify', { action: 'render_svg', design_json: eng.serializeDesign(d), out_path: '../../evil.svg' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-eda-schematic-pcb',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
