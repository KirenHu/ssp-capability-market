#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-dify');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const API_KEY = 'app-ephemeral-mock-secret-9876';

function startMockDify() {
  const state = { force401: false, force502: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const u = new URL(req.url, 'http://127.0.0.1');

      if (state.force502) {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html>502 Bad Gateway</html>');
      }
      if (state.force401 || req.headers.authorization !== `Bearer ${API_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 'unauthorized', message: `Invalid key ${req.headers.authorization || ''}` }));
      }
      if (u.pathname === '/console/api/apps' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          data: [
            { id: 'app-01', name: 'HR Assistant', mode: 'chat', description: 'Internal HR bot' },
            { id: 'app-02', name: 'Invoice Flow', mode: 'workflow', description: 'Invoice workflow' },
          ],
          has_more: false,
        }));
      }
      if (u.pathname === '/v1/chat-messages' && req.method === 'POST') {
        if (body.response_mode === 'streaming') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"event":"message","answer":"Hello "}\n\n');
          setTimeout(() => {
            res.write('data: {"event":"message","answer":"Enterprise!"}\n\n');
            res.write('data: {"event":"message_end","conversation_id":"conv-1"}\n\n');
            res.end();
          }, 15);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ answer: `Reply to: ${body.query}`, conversation_id: 'conv-blk-1' }));
      }
      if (u.pathname === '/v1/workflows/run' && req.method === 'POST') {
        if (body.response_mode === 'streaming') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"event":"text_chunk","data":{"text":"Part1-"}}\n\n');
          res.write('data: {"event":"workflow_finished","data":{"outputs":{"text":"Part1-Done"}}}\n\n');
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: { status: 'succeeded', outputs: { text: 'Workflow OK' } } }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state }));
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

const mock = await startMockDify();
try {
  await runCase('e2e_loopback_sync_apps_blocking_chat_and_workflow', false, async () => {
    process.env.DIFY_BASE_URL = mock.baseUrl;
    process.env.DIFY_API_KEY = API_KEY;

    const synced = await tools.dify_app_orchestrate.handler({ action: 'sync_apps' }, { dataDir, sandbox });
    assert.equal(synced.ok, true);
    assert.equal(synced.data.synced_count, 2);

    const saved = await tools.dify_app_orchestrate.handler({ action: 'list_saved_apps' }, { dataDir, sandbox });
    assert.equal(saved.data.length, 2);

    const chat = await tools.dify_app_orchestrate.handler(
      { action: 'invoke_chat', query: 'Ping Dify', response_mode: 'blocking' },
      { dataDir, sandbox }
    );
    assert.ok(JSON.stringify(chat.data).includes('Reply to: Ping Dify'));

    const wf = await tools.dify_app_orchestrate.handler(
      { action: 'invoke_workflow', inputs: { doc: 'inv-1' }, response_mode: 'blocking' },
      { dataDir, sandbox }
    );
    assert.ok(JSON.stringify(wf.data).includes('Workflow OK'));
  });

  await runCase('W2D12_T1_sse_chunk_and_401_redaction', true, async () => {
    const streamed = await tools.dify_app_orchestrate.handler(
      { action: 'invoke_chat', query: 'Stream test', response_mode: 'streaming', base_url: mock.baseUrl },
      { dataDir, sandbox }
    );
    assert.ok(JSON.stringify(streamed.data).includes('Hello Enterprise!'));

    mock.state.force401 = true;
    let caught = null;
    try {
      await tools.dify_app_orchestrate.handler({ action: 'invoke_chat', query: 'Fail auth', base_url: mock.baseUrl }, { dataDir, sandbox });
    } catch (err) {
      caught = err;
    } finally {
      mock.state.force401 = false;
    }
    assert.ok(caught, 'Expected 401 error');
    assert.ok(!caught.message.includes(API_KEY), 'DIFY_API_KEY must be redacted from 401 error');
  });

  await runCase('W2D12_T2_state_store_isolated_to_data_dir', true, async () => {
    const oldHome = process.env.HOME;
    process.env.HOME = '/nonexistent/unwritable-home-path';
    try {
      const synced = await tools.dify_app_orchestrate.handler({ action: 'sync_apps', base_url: mock.baseUrl }, { dataDir, sandbox });
      assert.equal(synced.ok, true);
      const stateText = fs.readFileSync(path.join(dataDir, 'dify-apps', 'state.json'), 'utf8');
      assert.ok(stateText.includes('HR Assistant'));
      assert.ok(!stateText.includes(API_KEY), 'Plaintext API key must never be written to state.json');
    } finally {
      process.env.HOME = oldHome;
    }
  });

  await runCase('W2D12_T3_malformed_json_502_and_bad_url', true, async () => {
    await assert.rejects(
      () => tools.dify_app_orchestrate.handler({ action: 'sync_apps', base_url: 'file:///etc/passwd' }, { dataDir, sandbox }),
      /http|url|protocol/i
    );
    mock.state.force502 = true;
    try {
      await assert.rejects(
        () => tools.dify_app_orchestrate.handler({ action: 'invoke_chat', query: '502 test', base_url: mock.baseUrl }, { dataDir, sandbox }),
        /502|HTTP/i
      );
    } finally {
      mock.state.force502 = false;
    }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-dify-app-orchestration-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
