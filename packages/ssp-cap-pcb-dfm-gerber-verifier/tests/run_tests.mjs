#!/usr/bin/env node
/**
 * Standalone End-to-End & Dirty-Data Boundary Test Suite
 * for ssp-cap-pcb-dfm-gerber-verifier
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function writeSyntheticGerberSet(dir, { includeOutline = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  // 20mm x 15mm board outline (FSLAX45Y45 -> 1e5 scale, mm)
  if (includeOutline) {
    const gko = [
      '%FSLAX45Y45*%',
      '%MOMM*%',
      '%ADD10C,0.1000*%',
      'D10*',
      'X0Y0D02*',
      'X2000000Y0D01*',
      'X2000000Y1500000D01*',
      'X0Y1500000D01*',
      'X0Y0D01*',
      'M02*',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'Board.GKO'), gko, 'utf8');
  }

  // Top Copper: 2 SMD pads at (5,5) and (15,10)
  const gtl = [
    '%FSLAX45Y45*%',
    '%MOMM*%',
    '%ADD10R,2.0000X2.0000*%',
    'D10*',
    'X500000Y500000D03*',
    'X1500000Y1000000D03*',
    'M02*',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'TopCopper.GTL'), gtl, 'utf8');

  // Top Soldermask openings matching the 2 pads
  const gts = [
    '%FSLAX45Y45*%',
    '%MOMM*%',
    '%ADD10R,2.1000X2.1000*%',
    'D10*',
    'X500000Y500000D03*',
    'X1500000Y1000000D03*',
    'M02*',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'TopMask.GTS'), gts, 'utf8');

  // Top Silkscreen: INTENTIONALLY draws a line straight across pad (5,5) soldermask opening!
  const gto = [
    '%FSLAX45Y45*%',
    '%MOMM*%',
    '%ADD10C,0.2500*%',
    'D10*',
    'X200000Y500000D02*',
    'X800000Y500000D01*',
    'M02*',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'TopSilk.GTO'), gto, 'utf8');

  // Excellon drill file
  const drl = ['M48', 'METRIC', 'T1C0.300', '%', 'T1', 'X10.0Y7.5', 'X12.0Y7.5', 'M30'].join('\n');
  fs.writeFileSync(path.join(dir, 'Drill.DRL'), drl, 'utf8');
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-pcb-verifier-tests';
  const pythonBin = opts.python || process.env.SSP_PYTHON || 'python3';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const callTool = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin });

  const results = [];
  async function runCase(name, dirty, fn) {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - start });
    } catch (err) {
      results.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - start, error: err?.message || String(err) });
    }
  }

  // Case 0: E2E electrical calculations + clean PCB snapshot audit
  await runCase('e2e_electrical_calc_and_pcb_snapshot_audit', false, async () => {
    const wRes = await callTool('pcb_electrical_calc', { subcommand: 'width', current: 2.0, oz: 1, dT: 10, layer: 'outer' });
    assert.equal(wRes.ok, true);
    assert.ok(wRes.result_text.includes('mil'));

    const zRes = await callTool('pcb_electrical_calc', { subcommand: 'zdiff_solve', target: 90, s: 6, h: 4.5, er: 4.2 });
    assert.equal(zRes.ok, true);
    assert.ok(zRes.result_text.includes('90'));

    const areaRes = await callTool('pcb_electrical_calc', { subcommand: 'area', w: 0.4, h: 0.4, t: 0.12 });
    assert.equal(areaRes.ok, true);
    assert.ok(areaRes.result_text.includes('合格'));

    const snap = {
      lines: [
        { net: 'VCC_5V', w: 30, x1: 0, y1: 0, x2: 200, y2: 0, layer: 1 },
        { net: 'VCC_5V', w: 8, x1: 200, y1: 0, x2: 260, y2: 0, layer: 1 }, // sudden neck-down bottleneck!
      ],
      vias: [
        { x: 100, y: 100, d: 24, h: 12, net: 'GND' },
        { x: 150, y: 100, d: 24, h: 12, net: 'VCC_5V' },
      ],
      pads: [
        { x: 150, y: 100, w: 40, h: 40, net: 'GND', layer: 1 }, // diff-net via-in-pad collision!
      ],
      comps: [{ id: 'U1', des: 'U1', layer: 1 }],
    };
    fs.writeFileSync(sandbox.resolve('clean_snap.json'), JSON.stringify(snap), 'utf8');
    const auditRes = await callTool('audit_pcb_snapshot', {
      snapshot_path: 'clean_snap.json',
      out_json_path: 'out/audit.json',
    });
    assert.equal(auditRes.ok, true);
    assert.equal(auditRes.metrics.bottleneck.count, 1, 'Must detect VCC_5V sudden neck-down bottleneck');
    assert.equal(auditRes.metrics.via_in_pad.diff_net, 1, 'Must detect diff-net via-in-pad P0 collision');
  });

  // T1: Synthetic Gerber silkscreen-over-soldermask overlap + missing GKO outline diagnostic
  await runCase('T1_gerber_silkscreen_over_pad_and_missing_outline', true, async () => {
    const gDir = sandbox.resolve('gerber_overlap');
    writeSyntheticGerberSet(gDir, { includeOutline: true });
    const res = await callTool('verify_gerber_dfm', {
      gerber_dir: 'gerber_overlap',
      scale: 40,
      margin: 1,
      out_json_path: 'out/gerber_overlap.json',
    });
    assert.equal(res.ok, true);
    assert.equal(res.report.board.w_mm, 20);
    assert.equal(res.report.board.h_mm, 15);
    const silkOverlap = res.report.overlaps['丝印∩阻焊开窗(顶层)'];
    assert.ok(silkOverlap && silkOverlap.clusters >= 1, 'Must detect intentional silkscreen-over-soldermask overlap');
    assert.ok(silkOverlap.total_mm2 > 0.1, 'Must report non-zero overlap area in mm²');
    assert.equal(res.report.drills['Drill.DRL'].total, 2);

    // Missing GKO outline -> must emit structured diagnostic instead of ZeroDivisionError
    const noGkoDir = sandbox.resolve('gerber_no_gko');
    writeSyntheticGerberSet(noGkoDir, { includeOutline: false });
    const noGkoRes = await callTool('verify_gerber_dfm', { gerber_dir: 'gerber_no_gko', scale: 40 });
    assert.equal(noGkoRes.ok, false);
    assert.ok(noGkoRes.report.missing_layers.includes('.GKO'));
    assert.ok(/板框/.test(noGkoRes.report.error));
  });

  // T2: Zero/negative physical parameters in pcb_calc.py rejected cleanly
  await runCase('T2_negative_zero_electrical_params', true, async () => {
    await assert.rejects(
      () => callTool('pcb_electrical_calc', { subcommand: 'width', current: 1.0, oz: 0 }),
      /E_INVALID_PARAM/
    );
    await assert.rejects(
      () => callTool('pcb_electrical_calc', { subcommand: 'z0', w: 0, h: 0.2, er: 4.2 }),
      /E_INVALID_PARAM/
    );
    await assert.rejects(
      () => callTool('pcb_electrical_calc', { subcommand: 'z0', w: 0.2, h: 0.2, er: -1 }),
      /E_INVALID_PARAM/
    );
    await assert.rejects(
      () => callTool('pcb_electrical_calc', { subcommand: 'area', w: 0.2, h: 0.2, t: 0 }),
      /E_INVALID_PARAM/
    );
  });

  // T3: Malformed PCB snapshot with null width & bad x1 + excessive scale=5000 OOM guard
  await runCase('T3_malformed_snapshot_null_fields_and_huge_scale_oom', true, async () => {
    const dirtySnap = {
      tracks: [
        { net: 'VCC', width: null, x1: 'bad', y1: null, x2: 10, y2: 20 },
        { net: 'VCC', width: 10, x1: 0, y1: 0, x2: 100, y2: 0 },
      ],
      vias: [],
      pads: [],
      comps: [],
    };
    fs.writeFileSync(sandbox.resolve('dirty_snap.json'), JSON.stringify(dirtySnap), 'utf8');
    const res = await callTool('audit_pcb_snapshot', { snapshot_path: 'dirty_snap.json' });
    assert.equal(res.ok, true, 'pcb_audit must handle tracks alias, null width, and bad coordinates cleanly');
    assert.equal(res.metrics.counts.lines, 2);
    assert.equal(res.metrics.line_width.min_mil, 10);

    await assert.rejects(
      () => callTool('verify_gerber_dfm', { gerber_dir: 'gerber_overlap', scale: 5000 }),
      /E_INVALID_SCALE/
    );
  });

  // T4: Path traversal, symlink escape, and zero writes to host ~/.pcb-industrial-design
  await runCase('T4_path_traversal_and_no_home_leak', true, async () => {
    const hostHomeDir = path.join(os.homedir(), '.pcb-industrial-design');
    const existedBefore = fs.existsSync(hostHomeDir);

    await assert.rejects(
      () => callTool('verify_gerber_dfm', { gerber_dir: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => callTool('verify_gerber_dfm', { gerber_dir: 'gerber_overlap', out_json_path: '../leak.json' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => callTool('audit_pcb_snapshot', { snapshot_path: '/etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    fs.symlinkSync('/etc/passwd', path.join(sandbox.root, 'sym_snap.json'));
    await assert.rejects(
      () => callTool('audit_pcb_snapshot', { snapshot_path: 'sym_snap.json' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );

    if (!existedBefore) {
      assert.equal(fs.existsSync(hostHomeDir), false, 'Must NEVER create ~/.pcb-industrial-design outside --data');
    }
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-pcb-dfm-gerber-verifier',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
