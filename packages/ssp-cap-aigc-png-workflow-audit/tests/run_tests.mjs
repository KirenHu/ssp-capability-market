#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}
function makePng(extraChunks = [], ihdrLen = 13) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(ihdrLen);
  if (ihdrLen >= 8) { ihdr.writeUInt32BE(512, 0); ihdr.writeUInt32BE(512, 4); }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), ...extraChunks, pngChunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-aigc-png';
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

  await run('W2C_S61_T1_ztxt_zlib_bomb_capped_without_oom', true, async () => {
    const compBomb = deflateSync(Buffer.alloc(20 * 1024 * 1024, 0x41));
    const ztxtData = Buffer.concat([Buffer.from('prompt\0\0', 'latin1'), compBomb]);
    fs.writeFileSync(path.join(sandbox.root, 'bomb.png'), makePng([pngChunk('zTXt', ztxtData)]));
    const res = await call('inspect_comfy_png_workflow', { png_paths: ['bomb.png'] });
    assert.equal(res.count, 1);
    assert.ok(String(res.items[0].error || '').includes('CHUNK_DECOMPRESSION_LIMIT'), `Expected CHUNK_DECOMPRESSION_LIMIT, got ${JSON.stringify(res.items[0])}`);
  });

  await run('W2C_S61_T2_truncated_ihdr_and_non_json_prompt_chunk', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'trunc_ihdr.png'), makePng([], 4));
    fs.writeFileSync(path.join(sandbox.root, 'bad_prompt.png'), makePng([pngChunk('tEXt', Buffer.from('prompt\0{corrupt_json'))]));
    const res = await call('inspect_comfy_png_workflow', { png_paths: ['trunc_ihdr.png', 'bad_prompt.png'] });
    assert.equal(res.count, 2);
    assert.ok(!String(res.items[0].error || '').includes('struct'), 'Truncated IHDR must not crash with struct.error');
    assert.ok(!String(res.items[1].error || '').includes('JSONDecode'), 'Bad prompt JSON must not crash with JSONDecodeError');
  });

  await run('W2C_S61_T3_comfyui_workflow_lora_extraction_and_csv_formula', true, async () => {
    const graph = {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sdxl_base_1.0.safetensors' } },
      '2': { class_type: 'LoraLoader', inputs: { model: ['1', 0], lora_name: 'detail_enhancer.safetensors', strength_model: 0.75 } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: '=1+1 masterpiece portrait' } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry' } },
      '5': { class_type: 'KSampler', inputs: { model: ['2', 0], positive: ['3', 0], negative: ['4', 0], seed: 12345, steps: 20, cfg: 7.0, sampler_name: 'euler', scheduler: 'normal' } },
    };
    fs.writeFileSync(path.join(sandbox.root, 'comfy.png'), makePng([pngChunk('tEXt', Buffer.from('prompt\0' + JSON.stringify(graph)))]));
    const res = await call('inspect_comfy_png_workflow', { png_paths: ['comfy.png'], out_csv_path: 'out/audit.csv' });
    assert.equal(res.items[0].base_model, 'sdxl_base_1.0.safetensors');
    assert.equal(res.items[0].loras.length, 1);
    assert.equal(res.items[0].loras[0].name, 'detail_enhancer.safetensors');
    const csv = fs.readFileSync(sandbox.resolve('out/audit.csv'), 'utf8');
    assert.ok(csv.includes("'=1+1 masterpiece portrait"), 'CSV formula prefix in prompt must be neutralized');
  });

  await run('W2C_S61_T4_csv_output_path_traversal_blocked', true, async () => {
    await assert.rejects(() => call('inspect_comfy_png_workflow', { png_paths: ['comfy.png'], out_csv_path: '../../tmp/pwn_comfy.csv' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    assert.equal(fs.existsSync('/tmp/pwn_comfy.csv'), false);
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-aigc-png-workflow-audit', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
