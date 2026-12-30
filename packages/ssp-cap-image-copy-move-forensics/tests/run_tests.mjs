#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { encodeGreyPng } from '../src/core/png.js';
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
  // W2C_S42_T1: PNG decompression/dimension bomb rejected before RGBA allocation
  await runCase('W2C_S42_T1_png_decompression_bomb_rejected', true, async () => {
    const tiny = encodeGreyPng(new Uint8Array([128]), 1, 1);
    const bomb = Buffer.from(tiny);
    // Patch IHDR width=65535, height=65535 (4.29B pixels)
    bomb.writeUInt32BE(65535, 16);
    bomb.writeUInt32BE(65535, 20);
    fs.writeFileSync(path.join(sandbox.root, 'bomb.png'), bomb);
    await assert.rejects(
      () => tools.get('detect_image_copy_move').handler({ image_path: 'bomb.png' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'IMAGE_DIMENSION_OR_SIZE_LIMIT_EXCEEDED'
    );
  });

  // W2C_S42_T2: synthetic textured 128x128 PNG with cloned 32x32 patch detected + clean SARIF
  await runCase('W2C_S42_T2_synthetic_copy_move_tampered_png_detected', true, async () => {
    const w = 128, h = 128;
    const px = new Uint8Array(w * h);
    // Deterministic smooth+textured synthetic background with strong gradients for block hashing
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const val = 128 + 70 * Math.sin(x * 0.25) * Math.cos(y * 0.21) + 40 * Math.sin((x + y * 1.3) * 0.37) + ((x * 7 + y * 13) % 29) - 14;
        px[y * w + x] = Math.max(0, Math.min(255, Math.round(val)));
      }
    }
    // Clone grid-aligned 32x32 patch from (16,16) to (64,64)
    for (let dy = 0; dy < 32; dy++) {
      for (let dx = 0; dx < 32; dx++) {
        px[(64 + dy) * w + (64 + dx)] = px[(16 + dy) * w + (16 + dx)];
      }
    }
    fs.writeFileSync(path.join(sandbox.root, 'tampered.png'), encodeGreyPng(px, w, h));
    const res = await tools.get('detect_image_copy_move').handler(
      { image_path: 'tampered.png', block_size: 16, include_sarif: true },
      { dataDir: sandbox.root, sandbox }
    );
    assert.ok(res.duplicate_pairs >= 1, 'Must detect cloned 32x32 patch');
    assert.equal(res.sarif.runs[0].tool.driver.name, 'image-copy-move-forensics');
    assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(JSON.stringify(res)));
  });

  // W2C_S42_T3: solid gray 64x64 and 1x1 PNG produce zero false tamper alerts & no NaN
  await runCase('W2C_S42_T3_solid_color_and_tiny_1x1_png', true, async () => {
    const solid = encodeGreyPng(new Uint8Array(64 * 64).fill(120), 64, 64);
    const tiny = encodeGreyPng(new Uint8Array([200]), 1, 1);
    fs.writeFileSync(path.join(sandbox.root, 'solid.png'), solid);
    fs.writeFileSync(path.join(sandbox.root, 'tiny.png'), tiny);
    const rSolid = await tools.get('detect_image_copy_move').handler({ image_path: 'solid.png' }, { dataDir: sandbox.root, sandbox });
    assert.equal(rSolid.duplicate_pairs, 0);
    assert.ok(!JSON.stringify(rSolid).includes('NaN'));
    const rTiny = await tools.get('detect_image_copy_move').handler({ image_path: 'tiny.png' }, { dataDir: sandbox.root, sandbox });
    assert.equal(rTiny.duplicate_pairs, 0);
    assert.ok(!JSON.stringify(rTiny).includes('NaN'));
  });

  // W2C_S42_T4: non-PNG renamed .png & path traversal rejected
  await runCase('W2C_S42_T4_corrupt_jpeg_renamed_png_and_path_escape', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'fake.png'), 'not a png file at all');
    await assert.rejects(
      () => tools.get('detect_image_copy_move').handler({ image_path: 'fake.png' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'NOT_PNG'
    );
    await assert.rejects(
      () => tools.get('detect_image_copy_move').handler({ image_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-image-copy-move-forensics', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
