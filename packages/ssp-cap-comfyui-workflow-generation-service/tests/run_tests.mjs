#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-comfy');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const TINY_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');

function startMockComfy() {
  const state = { promptFail400: false, promptFail500: false, traversalFilename: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/system_stats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ system: { os: 'posix', comfyui_version: '0.3.0' }, devices: [{ name: 'MockGPU', vram_total: 24e9 }] }));
      }
      if (u.pathname.startsWith('/object_info')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sdxl_base.safetensors', 'flux_dev.safetensors']] } } } }));
      }
      if (u.pathname === '/prompt' && req.method === 'POST') {
        if (state.promptFail400) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { type: 'invalid_prompt', message: 'Bad node' }, node_errors: { '3': { errors: ['missing input'] } } }));
        }
        if (state.promptFail500) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          return res.end('Internal ComfyUI crash');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ prompt_id: 'pid-mock-001', number: 1, node_errors: {} }));
      }
      if (u.pathname === '/history/pid-mock-001') {
        const fname = state.traversalFilename ? '../../escape.png' : 'render_001.png';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          'pid-mock-001': {
            status: { status_str: 'success', completed: true },
            outputs: { '9': { images: [{ filename: fname, subfolder: '', type: 'output' }] } },
          },
        }));
      }
      if (u.pathname === '/view') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(TINY_PNG);
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, state }));
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockComfy();
try {
  await runCase('e2e_loopback_stats_models_queue_and_history_download', false, async () => {
    process.env.COMFYUI_URL = mock.url;
    const stats = await tools.comfyui_workflow_ops.handler({ action: 'system_stats' }, { dataDir, sandbox });
    assert.equal(stats.data.system.comfyui_version, '0.3.0');

    const models = await tools.comfyui_workflow_ops.handler({ action: 'list_models', category: 'checkpoints' }, { dataDir, sandbox });
    assert.equal(models.data.count, 2);

    const queued = await tools.comfyui_workflow_ops.handler(
      { action: 'queue_prompt', workflow_json: { '1': { class_type: 'CheckpointLoaderSimple', inputs: {} } } },
      { dataDir, sandbox }
    );
    assert.equal(queued.data.prompt_id, 'pid-mock-001');

    const hist = await tools.comfyui_workflow_ops.handler(
      { action: 'get_history', prompt_id: 'pid-mock-001', download_outputs: true },
      { dataDir, sandbox }
    );
    assert.deepEqual(hist.data.saved_images, ['comfyui/output/render_001.png']);
    assert.equal(fs.readFileSync(path.join(dataDir, 'comfyui/output/render_001.png')).length, TINY_PNG.length);
  });

  await runCase('W2D26_T1_invalid_workflow_node_error_and_500', true, async () => {
    mock.state.promptFail400 = true;
    try {
      await assert.rejects(
        () => tools.comfyui_workflow_ops.handler({ action: 'queue_prompt', workflow_json: { '3': {} }, comfyui_url: mock.url }, { dataDir, sandbox }),
        (err) => err.status === 400 || /invalid_prompt|400/i.test(err.message)
      );
    } finally {
      mock.state.promptFail400 = false;
    }

    mock.state.promptFail500 = true;
    try {
      await assert.rejects(
        () => tools.comfyui_workflow_ops.handler({ action: 'queue_prompt', workflow_json: { '3': {} }, comfyui_url: mock.url }, { dataDir, sandbox }),
        (err) => err.status === 500 || /500/i.test(err.message)
      );
    } finally {
      mock.state.promptFail500 = false;
    }
  });

  await runCase('W2D26_T2_view_filename_traversal_blocked', true, async () => {
    mock.state.traversalFilename = true;
    try {
      await assert.rejects(
        () => tools.comfyui_workflow_ops.handler(
          { action: 'get_history', prompt_id: 'pid-mock-001', download_outputs: true, comfyui_url: mock.url },
          { dataDir, sandbox }
        ),
        (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
      );
    } finally {
      mock.state.traversalFilename = false;
    }
  });

  await runCase('W2D26_T3_non_http_comfyui_url_rejected', true, async () => {
    await assert.rejects(
      () => tools.comfyui_workflow_ops.handler({ action: 'system_stats', comfyui_url: 'file:///etc/passwd' }, { dataDir, sandbox }),
      (err) => err.code === 'E_INVALID_INPUT'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-comfyui-workflow-generation-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
