#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-openproject');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const TOKEN = 'op_ephemeral_token_553311';
const EXPECTED_AUTH = 'Basic ' + Buffer.from(`apikey:${TOKEN}`).toString('base64');

function startMock() {
  const state = { mode: 'ok', writeCalls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://127.0.0.1');

      if (state.mode === '422_hal') {
        res.writeHead(422, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'Error', errorIdentifier: 'urn:openproject-org:api:v3:errors:PropertyConstraintViolation', message: 'Subject can not be blank.' }));
      }
      if (state.mode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html><body>502 Bad Gateway</body></html>');
      }
      if (req.headers.authorization !== EXPECTED_AUTH) {
        res.writeHead(401, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'Error', message: `Unauthenticated ${req.headers.authorization || ''} ${process.env.OPENPROJECT_API_TOKEN || ''}` }));
      }
      if (u.pathname === '/api/v3/projects' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'Collection', total: 1, _embedded: { elements: [{ id: 1, identifier: 'erp', name: 'ERP Rollout' }] } }));
      }
      if (u.pathname === '/api/v3/work_packages' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'Collection', total: 1, _embedded: { elements: [{ id: 42, subject: 'API Gateway Upgrade' }] } }));
      }
      if (u.pathname === '/api/v3/work_packages/42' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'WorkPackage', id: 42, subject: 'API Gateway Upgrade' }));
      }
      if (u.pathname === '/api/v3/projects/1/work_packages' && req.method === 'POST') {
        state.writeCalls += 1;
        const parsed = JSON.parse(bodyStr);
        res.writeHead(201, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'WorkPackage', id: 43, subject: parsed.subject }));
      }
      if (u.pathname === '/api/v3/work_packages/42/attachments' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/hal+json' });
        return res.end(JSON.stringify({ _type: 'Attachment', id: 9, fileName: 'spec.txt' }));
      }
      res.writeHead(404, { 'Content-Type': 'application/hal+json' });
      res.end(JSON.stringify({ _type: 'Error', message: 'Not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state })));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('e2e_loopback_projects_wps_and_sandboxed_attachment', false, async () => {
    process.env.OPENPROJECT_BASE_URL = mock.baseUrl;
    process.env.OPENPROJECT_API_TOKEN = TOKEN;

    const projs = await tool.handler({ action: 'list_projects' }, { dataDir, sandbox });
    assert.equal(projs.data._embedded.elements[0].identifier, 'erp');

    const wp = await tool.handler({ action: 'get_work_package', work_package_id: 42 }, { dataDir, sandbox });
    assert.equal(wp.data.id, 42);

    const created = await tool.handler({ action: 'create_work_package', project_id: 1, payload: { subject: 'New Task' }, approved: true }, { dataDir, sandbox });
    assert.equal(created.data.id, 43);

    fs.writeFileSync(path.join(dataDir, 'spec.txt'), 'design spec');
    const att = await tool.handler({ action: 'upload_attachment', work_package_id: 42, file_path: 'spec.txt', approved: true }, { dataDir, sandbox });
    assert.equal(att.data.id, 9);
  });

  await runCase('W2D17_T1_attachment_traversal_blocked', true, async () => {
    process.env.OPENPROJECT_API_TOKEN = TOKEN;
    await assert.rejects(
      () => tool.handler({ action: 'upload_attachment', work_package_id: 42, file_path: '../../etc/passwd', approved: true }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const sym = path.join(dataDir, 'evil-link.txt');
    try { fs.unlinkSync(sym); } catch {}
    fs.symlinkSync('/etc/passwd', sym);
    await assert.rejects(
      () => tool.handler({ action: 'upload_attachment', work_package_id: 42, file_path: 'evil-link.txt', approved: true }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2D17_T2_401_redaction_and_unapproved_write', true, async () => {
    const before = mock.state.writeCalls;
    await assert.rejects(
      () => tool.handler({ action: 'create_work_package', project_id: 1, payload: { subject: 'Blocked' }, approved: false }, { dataDir, sandbox }),
      (e) => e.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.writeCalls, before);

    const wrongTok = 'op_wrong_secret_tok_999';
    const wrongB64 = Buffer.from(`apikey:${wrongTok}`).toString('base64');
    process.env.OPENPROJECT_API_TOKEN = wrongTok;
    let caught = null;
    try {
      await tool.handler({ action: 'list_projects', base_url: mock.baseUrl }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes(wrongTok), 'Token must be redacted');
    assert.ok(!caught.message.includes(wrongB64), 'Basic auth base64 must be redacted');
  });

  await runCase('W2D17_T3_hal_error_envelope_and_502_html', true, async () => {
    process.env.OPENPROJECT_API_TOKEN = TOKEN;
    mock.state.mode = '422_hal';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'list_projects', base_url: mock.baseUrl }, { dataDir, sandbox }),
        (e) => e.status === 422 && /Subject can not be blank/.test(e.message)
      );
    } finally { mock.state.mode = 'ok'; }

    mock.state.mode = '502_html';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'list_projects', base_url: mock.baseUrl }, { dataDir, sandbox }),
        (e) => e.status === 502
      );
    } finally { mock.state.mode = 'ok'; }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-openproject-pms', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
