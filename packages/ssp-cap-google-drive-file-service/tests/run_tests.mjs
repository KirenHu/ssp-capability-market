#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-gdrive');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const TOKEN = 'ya29.ephemeral_drive_token_665544';

function startMock() {
  const state = { uploadCalls: 0 };
  let origin = '';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.url === '/upload/session/1' && req.method === 'PUT') {
        state.uploadCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'file-up-1', name: 'report.txt', mimeType: 'text/plain', size: String(Buffer.concat(chunks).length) }));
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `Invalid auth ${req.headers.authorization || ''}` } }));
      }
      if (u.pathname === '/drive/v3/files' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ files: [{ id: 'file-1', name: 'budget.csv', mimeType: 'text/csv', size: '12' }] }));
      }
      if (u.pathname === '/drive/v3/files/file-1' && req.method === 'GET') {
        if (u.searchParams.get('alt') === 'media') {
          res.writeHead(200, { 'Content-Type': 'text/csv' });
          return res.end('col1,col2\n1,2\n');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'file-1', name: 'budget.csv', mimeType: 'text/csv', size: '14' }));
      }
      if (u.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
        res.writeHead(200, { Location: `${origin}/upload/session/1` });
        return res.end();
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    origin = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, origin, state });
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
  await runCase('e2e_loopback_drive_list_download_and_approved_upload', false, async () => {
    process.env.GDRIVE_API_BASE = mock.origin;
    process.env.GDRIVE_ACCESS_TOKEN = TOKEN;

    const listed = await tool.handler({ action: 'list', query: 'budget' }, { dataDir, sandbox });
    assert.equal(listed.data.files[0].id, 'file-1');

    const dl = await tool.handler({ action: 'download', file_id: 'file-1', local_path: 'downloads/budget.csv' }, { dataDir, sandbox });
    assert.equal(dl.ok, true);
    assert.ok(fs.readFileSync(path.join(dataDir, 'downloads/budget.csv'), 'utf8').includes('col1,col2'));

    fs.writeFileSync(path.join(dataDir, 'report.txt'), 'Q4 summary');
    const up = await tool.handler({ action: 'upload', local_path: 'report.txt', approved: true }, { dataDir, sandbox });
    assert.equal(up.data.id, 'file-up-1');
  });

  await runCase('W2D14_T1_query_quote_escape_injection', true, async () => {
    const res = await tool.handler({ action: 'escape_query', query: "' or '1'='1' \\" }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(res.data.escaped, "\\' or \\'1\\'=\\'1\\' \\\\");
  });

  await runCase('W2D14_T2_download_upload_traversal_blocked', true, async () => {
    process.env.GDRIVE_ACCESS_TOKEN = TOKEN;
    await assert.rejects(
      () => tool.handler({ action: 'download', file_id: 'file-1', local_path: '../../escape.bin' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tool.handler({ action: 'upload', local_path: '../../etc/passwd', approved: true }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const sym = path.join(dataDir, 'bad-link.txt');
    try { fs.unlinkSync(sym); } catch {}
    fs.symlinkSync('/etc/passwd', sym);
    await assert.rejects(
      () => tool.handler({ action: 'upload', local_path: 'bad-link.txt', approved: true }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2D14_T3_401_redaction_and_unapproved_upload', true, async () => {
    const before = mock.state.uploadCalls;
    await assert.rejects(
      () => tool.handler({ action: 'upload', local_path: 'report.txt', approved: false }, { dataDir, sandbox }),
      (e) => e.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.uploadCalls, before);

    const wrongTok = 'ya29.wrong_secret_tok_12345';
    process.env.GDRIVE_ACCESS_TOKEN = wrongTok;
    let caught = null;
    try {
      await tool.handler({ action: 'list', api_base_url: mock.origin }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes(wrongTok), 'Bearer token must be redacted on 401');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-google-drive-file-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
