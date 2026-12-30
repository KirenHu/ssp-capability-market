#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function makeMinimalPng(w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', Buffer.alloc(4)), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-media-gate';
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

  await run('W2C_S60_T1_jpeg_seglen_zero_infinite_loop_fixed', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'loop.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00, 0xff, 0xd9]));
    const t0 = Date.now();
    const res = await call('check_media_publish_spec', { platform: '小红书', media_paths: ['loop.jpg'] });
    assert.ok(Date.now() - t0 < 5000, 'Must terminate immediately without infinite loop');
    assert.equal(res.results[0].fact.w, null);
  });

  await run('W2C_S60_T2_png_4gb_chunk_length_oom_and_truncated_ihdr', true, async () => {
    const png4g = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from('tEXt'), Buffer.alloc(4)]);
    const pngTrunc = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 4]), Buffer.from('IHDR'), Buffer.alloc(4)]);
    const gifTrunc = Buffer.from('GIF89a\x01');
    fs.writeFileSync(path.join(sandbox.root, 'oom.png'), png4g);
    fs.writeFileSync(path.join(sandbox.root, 'trunc.png'), pngTrunc);
    fs.writeFileSync(path.join(sandbox.root, 'trunc.gif'), gifTrunc);
    const res = await call('check_media_publish_spec', { platform: '小红书', media_paths: ['oom.png', 'trunc.png', 'trunc.gif'] });
    assert.equal(res.results.length, 3);
    assert.equal(res.results[0].fact.w, null);
    assert.equal(res.results[1].fact.w, null);
    assert.equal(res.results[2].fact.w, null);
  });

  await run('W2C_S60_T3_valid_png_aspect_and_dimension_gate', false, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'ok_xhs.png'), makeMinimalPng(1242, 1660));
    fs.writeFileSync(path.join(sandbox.root, 'tiny.png'), makeMinimalPng(100, 100));
    const okRes = await call('check_media_publish_spec', { platform: '小红书', media_paths: ['ok_xhs.png'] });
    assert.equal(okRes.passed, true);
    const failRes = await call('check_media_publish_spec', { platform: '小红书', media_paths: ['tiny.png'] });
    assert.equal(failRes.passed, false);
    const plats = await call('list_publish_platform_specs', { query: '小红书' });
    assert.ok(plats.platforms.length >= 1);
  });

  await run('W2C_S60_T4_media_path_traversal_blocked', true, async () => {
    await assert.rejects(() => call('check_media_publish_spec', { platform: '小红书', media_paths: ['../../etc/passwd'] }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    await assert.rejects(() => call('check_media_publish_spec', { media_dir: '../../etc' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-publish-media-spec-gate', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
