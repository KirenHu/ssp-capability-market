#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createRaster, drawLine, drawDisc, encodePng, decodeImage } from '../src/core/src/image.js';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-plot-digitizer';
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

  await run('W2C_S53_T1_degenerate_collinear_or_zero_log_axis', true, async () => {
    await assert.rejects(
      () => call('calibrate_plot_axes', {
        x_points: [{ pixel: 100, value: 0 }, { pixel: 100, value: 10 }],
        y_points: [{ pixel: 180, value: 0 }, { pixel: 20, value: 20 }],
      }),
      (e) => e.code === 'INVALID_CALIBRATION'
    );
    await assert.rejects(
      () => call('calibrate_plot_axes', {
        x_points: [{ pixel: 20, value: 0 }, { pixel: 180, value: 10 }],
        y_points: [{ pixel: 180, value: 0 }, { pixel: 20, value: 100 }],
        y_scale: 'log10',
      }),
      (e) => e.code === 'INVALID_CALIBRATION'
    );
  });

  await run('W2C_S53_T2_out_of_bounds_draw_disc_and_png_bomb', true, async () => {
    const img = createRaster(40, 40, [255, 255, 255, 255]);
    drawDisc(img, -5, -5, 4, [255, 0, 0, 255]);
    drawDisc(img, 50, 50, 4, [255, 0, 0, 255]);
    assert.equal(img.data.length, 40 * 40 * 4);
    // Crafted PNG header claiming 50000 x 50000 pixels
    const fakeBomb = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakeBomb, 0);
    fakeBomb.writeUInt32BE(13, 8);
    fakeBomb.write('IHDR', 12, 'ascii');
    fakeBomb.writeUInt32BE(50000, 16);
    fakeBomb.writeUInt32BE(50000, 20);
    assert.throws(() => decodeImage(fakeBomb), (e) => e.code === 'IMAGE_TOO_LARGE');
  });

  await run('W2C_S53_T3_synthetic_linear_curve_roundtrip', false, async () => {
    const img = createRaster(200, 200, [255, 255, 255, 255]);
    drawLine(img, 20, 180, 180, 20, [220, 20, 20, 255], 3);
    fs.writeFileSync(path.join(sandbox.root, 'line.png'), encodePng(img));
    const calRes = await call('calibrate_plot_axes', {
      x_points: [{ pixel: 20, value: 0 }, { pixel: 180, value: 10 }],
      y_points: [{ pixel: 180, value: 0 }, { pixel: 20, value: 20 }],
    });
    const dig = await call('digitize_plot_curve', {
      image_path: 'line.png',
      calibration: calRes.calibration,
      target_color: { r: 220, g: 20, b: 20, tolerance: 50 },
      series_name: 'y_eq_2x',
      out_csv_path: 'out/line.csv',
    });
    assert.ok(dig.point_count >= 10, `Expected >= 10 points, got ${dig.point_count}`);
    const mid = dig.points[Math.floor(dig.points.length / 2)];
    assert.ok(Math.abs(mid.y - 2 * mid.x) < 0.8, `Expected y≈2x, got (${mid.x}, ${mid.y})`);
  });

  await run('W2C_S53_T4_csv_formula_series_name_and_path_escape', true, async () => {
    const calRes = await call('calibrate_plot_axes', {
      x_points: [{ pixel: 20, value: 0 }, { pixel: 180, value: 10 }],
      y_points: [{ pixel: 180, value: 0 }, { pixel: 20, value: 20 }],
    });
    const dig = await call('digitize_plot_curve', {
      image_path: 'line.png',
      calibration: calRes.calibration,
      target_color: { r: 220, g: 20, b: 20, tolerance: 50 },
      series_name: '=HYPERLINK("http://evil","click")',
    });
    assert.ok(dig.csv.includes("'=HYPERLINK"), 'Formula prefix must be neutralized');
    await assert.rejects(() => call('digitize_plot_curve', { image_path: '../../etc/passwd', calibration: calRes.calibration, target_color: { r: 255, g: 0, b: 0 } }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-scientific-plot-digitizer', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
