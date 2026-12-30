#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-video');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const API_KEY = 'sk-dashscope-ephemeral-secret-3322';
// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
// Minimal MP4 ftyp header
const TINY_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

function startMockVideoProvider() {
  const state = { submits: 0, force401: false, failTask: false, origin: '' };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/videos/out.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        return res.end(TINY_MP4);
      }
      if (state.force401 || req.headers.authorization !== `Bearer ${API_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: `Invalid auth ${req.headers.authorization || ''}` }));
      }
      if (u.pathname.endsWith('/services/aigc/video-generation/video-synthesis') && req.method === 'POST') {
        state.submits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ output: { task_id: 'vid-task-001', task_status: 'PENDING' } }));
      }
      if (u.pathname.endsWith('/tasks/vid-task-001')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (state.failTask) {
          return res.end(JSON.stringify({ output: { task_id: 'vid-task-001', task_status: 'FAILED', message: 'content policy rejected' } }));
        }
        return res.end(JSON.stringify({ output: { task_id: 'vid-task-001', task_status: 'SUCCEEDED', video_url: `${state.origin}/videos/out.mp4` } }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.origin = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, endpointBase: `${state.origin}/api/v1`, state });
    });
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

const mock = await startMockVideoProvider();
try {
  await runCase('e2e_loopback_submit_poll_and_save_mp4', false, async () => {
    process.env.DASHSCOPE_API_KEY = API_KEY;
    fs.writeFileSync(path.join(dataDir, 'ref.png'), TINY_PNG);

    const val = await tools.ai_video_generate_and_poll.handler(
      { provider: 'dashscope', action: 'validate_reference_image', source_image_path: 'ref.png' },
      { dataDir, sandbox }
    );
    assert.equal(val.data.media_type, 'image/png');

    const sub = await tools.ai_video_generate_and_poll.handler(
      { provider: 'dashscope', action: 'submit_video', endpoint_base: mock.endpointBase, prompt: 'Sunset over harbor', source_image_path: 'ref.png', approved: true },
      { dataDir, sandbox }
    );
    assert.equal(sub.data.task_id, 'vid-task-001');

    const polled = await tools.ai_video_generate_and_poll.handler(
      { provider: 'dashscope', action: 'poll_task', endpoint_base: mock.endpointBase, task_id: 'vid-task-001', out_path: 'videos/clip.mp4' },
      { dataDir, sandbox }
    );
    assert.equal(polled.data.status, 'SUCCEEDED');
    assert.equal(polled.data.saved_path, 'videos/clip.mp4');
    assert.equal(fs.readFileSync(path.join(dataDir, 'videos/clip.mp4')).length, TINY_MP4.length);
  });

  await runCase('W2D24_T1_reference_image_traversal_and_magic_check', true, async () => {
    await assert.rejects(
      () => tools.ai_video_generate_and_poll.handler({ provider: 'dashscope', action: 'validate_reference_image', source_image_path: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    fs.writeFileSync(path.join(dataDir, 'fake.png'), 'not actually a png file');
    await assert.rejects(
      () => tools.ai_video_generate_and_poll.handler({ provider: 'dashscope', action: 'validate_reference_image', source_image_path: 'fake.png' }, { dataDir, sandbox }),
      /supported PNG, JPEG, WebP, or GIF/i
    );
  });

  await runCase('W2D24_T2_unapproved_billable_submit_and_401_redaction', true, async () => {
    const before = mock.state.submits;
    await assert.rejects(
      () => tools.ai_video_generate_and_poll.handler({ provider: 'dashscope', action: 'submit_video', endpoint_base: mock.endpointBase, prompt: 'No approval', approved: false }, { dataDir, sandbox }),
      (err) => err.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.submits, before, 'Unapproved submit must not hit provider');

    mock.state.force401 = true;
    let caught = null;
    try {
      await tools.ai_video_generate_and_poll.handler({ provider: 'dashscope', action: 'poll_task', endpoint_base: mock.endpointBase, task_id: 'vid-task-001' }, { dataDir, sandbox });
    } catch (err) {
      caught = err;
    } finally {
      mock.state.force401 = false;
    }
    assert.ok(caught, 'Expected 401 error');
    assert.ok(!caught.message.includes(API_KEY), 'Provider API key must be redacted on 401');
  });

  await runCase('W2D24_T3_out_path_traversal_and_failed_task_status', true, async () => {
    await assert.rejects(
      () => tools.ai_video_generate_and_poll.handler({ provider: 'dashscope', action: 'poll_task', endpoint_base: mock.endpointBase, task_id: 'vid-task-001', out_path: '../../escape.mp4' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    mock.state.failTask = true;
    try {
      const res = await tools.ai_video_generate_and_poll.handler(
        { provider: 'dashscope', action: 'poll_task', endpoint_base: mock.endpointBase, task_id: 'vid-task-001', out_path: 'videos/should-not-exist.mp4' },
        { dataDir, sandbox }
      );
      assert.equal(res.ok, false);
      assert.equal(res.data.status, 'FAILED');
      assert.equal(fs.existsSync(path.join(dataDir, 'videos/should-not-exist.mp4')), false);
    } finally {
      mock.state.failTask = false;
    }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-ai-video-generation-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
