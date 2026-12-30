#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-png-visual-regression-diff
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function buildSolidPng(width, height, rgba, pixelOverrides = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const pOff = rowOff + 1 + x * 4;
      raw[pOff] = rgba[0];
      raw[pOff + 1] = rgba[1];
      raw[pOff + 2] = rgba[2];
      raw[pOff + 3] = rgba[3];
    }
  }
  for (const ov of pixelOverrides) {
    const pOff = ov.y * (1 + width * 4) + 1 + ov.x * 4;
    raw[pOff] = ov.rgba[0];
    raw[pOff + 1] = ov.rgba[1];
    raw[pOff + 2] = ov.rgba[2];
    raw[pOff + 3] = ov.rgba[3];
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-visual-diff-tests';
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

  // T1: Dimension mismatch (100x80 vs 120x80 PNG) must return clean dimensions_match=false, passed=false
  await runCase('T1_mismatched_dimensions_png', true, async () => {
    fs.writeFileSync(sandbox.resolve('base_100x80.png'), buildSolidPng(100, 80, [255, 255, 255, 255]));
    fs.writeFileSync(sandbox.resolve('cand_120x80.png'), buildSolidPng(120, 80, [255, 255, 255, 255]));
    const res = await call('compare_visual_png', {
      baseline_path: 'base_100x80.png',
      candidate_path: 'cand_120x80.png',
    });
    assert.equal(res.dimensions_match, false);
    assert.equal(res.passed, false);
  });

  // T2: Corrupt truncated PNG & fake text file renamed .png fail loudly
  await runCase('T2_corrupt_truncated_png_and_fake_ext', true, async () => {
    fs.writeFileSync(sandbox.resolve('trunc.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]));
    fs.writeFileSync(sandbox.resolve('fake.png'), 'not a png at all', 'utf8');
    fs.writeFileSync(sandbox.resolve('valid_10x10.png'), buildSolidPng(10, 10, [240, 240, 240, 255]));

    await assert.rejects(() => call('compare_visual_png', { baseline_path: 'trunc.png', candidate_path: 'valid_10x10.png' }), /PNG|truncated/i);
    await assert.rejects(() => call('compare_visual_png', { baseline_path: 'fake.png', candidate_path: 'valid_10x10.png' }), /PNG|signature/i);
  });

  // T3: 1-pixel diff (1.0%) fails at max_diff_percent=0.5, passes when masked by ignore_regions + OOB clamping
  await runCase('T3_threshold_zero_and_ignore_region_oob', true, async () => {
    fs.writeFileSync(sandbox.resolve('p_base.png'), buildSolidPng(10, 10, [255, 255, 255, 255]));
    fs.writeFileSync(sandbox.resolve('p_cand.png'), buildSolidPng(10, 10, [255, 255, 255, 255], [{ x: 3, y: 4, rgba: [0, 0, 0, 255] }]));

    const unmasked = await call('compare_visual_png', {
      baseline_path: 'p_base.png',
      candidate_path: 'p_cand.png',
      out_diff_path: 'out/diff_unmasked.png',
      threshold: 0,
      max_diff_percent: 0.5,
    });
    assert.equal(unmasked.dimensions_match, true);
    assert.equal(unmasked.diff_pixels, 1);
    assert.equal(unmasked.passed, false);

    const masked = await call('compare_visual_png', {
      baseline_path: 'p_base.png',
      candidate_path: 'p_cand.png',
      threshold: 0,
      max_diff_percent: 0.5,
      ignore_regions: [{ x: 3, y: 4, w: 1, h: 1 }],
    });
    assert.equal(masked.diff_pixels, 0);
    assert.equal(masked.passed, true);

    const oob = await call('compare_visual_png', {
      baseline_path: 'p_base.png',
      candidate_path: 'p_cand.png',
      threshold: 0,
      max_diff_percent: 0.5,
      ignore_regions: [{ x: -5, y: -5, w: 9999, h: 9999 }],
    });
    assert.equal(oob.diff_pixels, 0);
    assert.equal(oob.passed, true);
  });

  // T4: Path traversal rejection + state isolated inside --data/.state
  await runCase('T4_path_traversal_and_home_isolation', true, async () => {
    await assert.rejects(
      () => call('compare_visual_png', { baseline_path: '../../etc/passwd', candidate_path: 'p_cand.png' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('compare_visual_png', { baseline_path: 'p_base.png', candidate_path: 'p_cand.png', out_diff_path: '../escape.png' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    assert.ok(fs.existsSync(path.join(sandbox.root, '.state')), 'Engine state must stay confined inside --data/.state');
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-png-visual-regression-diff',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
