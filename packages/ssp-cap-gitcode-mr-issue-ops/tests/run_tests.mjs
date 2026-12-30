#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-gitcode');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const TOKEN = 'gc_pat_ephemeral_token_9876543210';

function startMock() {
  const state = { mode: 'ok', requests: 0, uploaded: null };
  let baseOrigin = '';
  const server = http.createServer((req, res) => {
    state.requests += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const u = new URL(req.url, 'http://127.0.0.1');

      if (u.pathname === '/raw/att.png') {
        const buf = state.uploaded || Buffer.from('PNG');
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(buf.length) });
        return res.end(buf);
      }
      if (state.mode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error_message: 'rate limit exceeded' }));
      }
      if (state.mode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html>Gateway Error</html>');
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error_code: 401, error_message: `Bad auth ${req.headers.authorization || ''}` }));
      }
      if (u.pathname === '/api/v5/repos/acme/app/pulls' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify([{ number: 7, state: 'open', title: 'Add CI', source_branch: 'ci', target_branch: 'main' }]));
      }
      if (u.pathname === '/api/v5/repos/acme/app/issues' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ number: '15', state: 'open', title: body.title, html_url: 'https://gitcode.com/acme/app/issues/15' }));
      }
      if (u.pathname === '/api/v5/repos/acme/app/img/upload' && req.method === 'POST') {
        state.uploaded = Buffer.from(body.body, 'base64');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, path: '/raw/att.png', full_path: `${baseOrigin}/raw/att.png` }));
      }
      if (u.pathname === '/api/v5/repos/acme/app/pulls/7/comments' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'disc_01', note_id: 901, body: body.body }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error_message: 'not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    baseOrigin = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, apiBase: `${baseOrigin}/api/v5`, state });
  }));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('e2e_loopback_mr_issue_and_sandboxed_comment_upload', false, async () => {
    process.env.GITCODE_API_BASE = mock.apiBase;
    process.env.GITCODE_TOKEN = TOKEN;
    fs.writeFileSync(path.join(dataDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const mrs = await tool.handler({ owner: 'acme', repo: 'app', action: 'list_mrs' }, { dataDir, sandbox });
    assert.equal(mrs.ok, true);
    assert.equal(mrs.data.items[0].number, 7);

    const iss = await tool.handler({ owner: 'acme', repo: 'app', action: 'create_issue', title: 'Fix bug', body: 'Details' }, { dataDir, sandbox });
    assert.equal(iss.data.number, 15);

    const cmt = await tool.handler({ owner: 'acme', repo: 'app', action: 'post_comment', number: 7, body: 'LGTM', attachment_path: 'shot.png' }, { dataDir, sandbox });
    assert.equal(cmt.data.id, 901);
    assert.equal(cmt.data.images_count, 1);
  });

  await runCase('W2D04_T1_401_redaction_and_empty_token', true, async () => {
    const before = mock.state.requests;
    delete process.env.GITCODE_TOKEN;
    await assert.rejects(
      () => tool.handler({ owner: 'acme', repo: 'app', action: 'list_mrs', api_base: mock.apiBase }, { dataDir, sandbox }),
      (e) => e.code === 'E_AUTH_MISSING'
    );
    assert.equal(mock.state.requests, before, 'Empty token must fail before HTTP call');

    process.env.GITCODE_TOKEN = 'gc_wrong_secret_xyz999';
    let caught = null;
    try {
      await tool.handler({ owner: 'acme', repo: 'app', action: 'list_mrs', api_base: mock.apiBase }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes('gc_wrong_secret_xyz999'), 'Token must be redacted from 401 error');
  });

  await runCase('W2D04_T2_upload_traversal_and_owner_repo_escape', true, async () => {
    process.env.GITCODE_TOKEN = TOKEN;
    await assert.rejects(
      () => tool.handler({ owner: 'acme', repo: 'app', action: 'post_comment', number: 7, body: 'x', attachment_path: '../../etc/passwd', api_base: mock.apiBase }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tool.handler({ owner: '../../etc', repo: 'app', action: 'list_mrs', api_base: mock.apiBase }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_INPUT'
    );
  });

  await runCase('W2D04_T3_429_and_malformed_json_502', true, async () => {
    process.env.GITCODE_TOKEN = TOKEN;
    mock.state.mode = '429';
    try {
      await assert.rejects(
        () => tool.handler({ owner: 'acme', repo: 'app', action: 'list_mrs', api_base: mock.apiBase }, { dataDir, sandbox }),
        (e) => e.status === 429 && e.retryable === true
      );
    } finally { mock.state.mode = 'ok'; }

    mock.state.mode = '502_html';
    try {
      await assert.rejects(
        () => tool.handler({ owner: 'acme', repo: 'app', action: 'list_mrs', api_base: mock.apiBase }, { dataDir, sandbox }),
        (e) => e.status === 502 && !/SyntaxError/.test(e.name)
      );
    } finally { mock.state.mode = 'ok'; }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-gitcode-mr-issue-ops', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
