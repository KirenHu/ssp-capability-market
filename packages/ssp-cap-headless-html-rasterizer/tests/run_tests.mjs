#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  // T22_1: oversized dimensions (50000x50000), scale<=0/NaN, and invalid format='bmp' rejected
  await runCase('T22_1_raster_oversized_dimensions_and_bad_format', true, async () => {
    await assert.rejects(
      () => tools.get('html_rasterize_image').handler({ html: '<div>hi</div>', width: 50000, height: 50000, scale: 4 }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'E_INVALID_RENDER_PARAMS'
    );
    await assert.rejects(
      () => tools.get('html_rasterize_image').handler({ html: '<div>hi</div>', width: 100, height: 100, scale: 0 }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'E_INVALID_RENDER_PARAMS'
    );
    await assert.rejects(
      () => tools.get('html_rasterize_image').handler({ html: '<div>hi</div>', width: 100, height: 100, format: 'bmp' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'E_INVALID_RENDER_PARAMS'
    );
  });

  // T22_2: valid PNG magic bytes offline + script tag ignored
  await runCase('T22_2_raster_valid_png_magic_bytes_offline', true, async () => {
    const html = '<div style="display:flex;width:400px;height:200px;background:#0f172a;padding:20px"><script>throw new Error("must not execute")</script><div style="width:120px;height:80px;background:#38bdf8;border-radius:12px"></div></div>';
    const res = await tools.get('html_rasterize_image').handler(
      { html, width: 400, height: 200, scale: 1, format: 'png', out_path: 'out/card.png' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.ok, true);
    assert.equal(res.media_type, 'image/png');
    assert.ok(res.size_bytes > 50);
    const bytes = fs.readFileSync(path.join(sandbox.root, 'out/card.png'));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Exact PNG magic header required');
  });

  // T22_3: font_files & out_path traversal rejected with E_SANDBOX_VIOLATION
  await runCase('T22_3_raster_font_and_out_path_traversal_blocked', true, async () => {
    await assert.rejects(
      () => tools.get('html_rasterize_image').handler({ html: '<div>x</div>', width: 100, height: 100, font_files: ['../../etc/passwd'] }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.get('html_rasterize_image').handler({ html: '<div>x</div>', width: 100, height: 100, out_path: '../escape.png' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-headless-html-rasterizer', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
