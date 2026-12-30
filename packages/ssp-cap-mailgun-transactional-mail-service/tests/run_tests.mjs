#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-mailgun');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const API_KEY = 'key-ephemeral-mailgun-774411';
const EXPECTED_AUTH = 'Basic ' + Buffer.from('api:' + API_KEY).toString('base64');

function startMock() {
  const state = { mode: 'ok', sendCalls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (state.mode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Too many requests' }));
      }
      if (state.mode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html><body>502 Bad Gateway</body></html>');
      }
      if (req.headers.authorization !== EXPECTED_AUTH) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: `Forbidden auth ${req.headers.authorization || ''} / ${process.env.MAILGUN_API_KEY || ''}` }));
      }
      if (u.pathname === '/v3/domains') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ name: 'mg.example.com', state: 'active' }] }));
      }
      if (u.pathname === '/v3/mg.example.com/events') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ id: 'ev-1', event: 'delivered', recipient: 'ops@example.com' }] }));
      }
      if (u.pathname === '/v3/mg.example.com/messages' && req.method === 'POST') {
        state.sendCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: '<msg-1@mg.example.com>', message: 'Queued. Thank you.' }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, apiBase: `http://127.0.0.1:${server.address().port}/v3`, state })));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('e2e_loopback_domains_events_and_approved_send', false, async () => {
    process.env.MAILGUN_API_BASE = mock.apiBase;
    process.env.MAILGUN_API_KEY = API_KEY;
    process.env.MAILGUN_DOMAIN = 'mg.example.com';

    const doms = await tool.handler({ action: 'list_domains' }, { dataDir, sandbox });
    assert.equal(doms.data.items[0].name, 'mg.example.com');

    const evs = await tool.handler({ action: 'list_events', domain: 'mg.example.com' }, { dataDir, sandbox });
    assert.equal(evs.data.items[0].event, 'delivered');

    const sent = await tool.handler({
      action: 'send_message',
      domain: 'mg.example.com',
      from: 'noreply@mg.example.com',
      to: ['ops@example.com'],
      subject: 'Deploy Alert',
      text: 'All green',
      approved: true,
    }, { dataDir, sandbox });
    assert.equal(sent.data.id, '<msg-1@mg.example.com>');
  });

  await runCase('W2D16_T1_401_redacts_api_key_and_unapproved_send', true, async () => {
    const before = mock.state.sendCalls;
    await assert.rejects(
      () => tool.handler({
        action: 'send_message',
        domain: 'mg.example.com',
        from: 'a@mg.example.com',
        to: ['b@example.com'],
        subject: 'Hi',
        text: 'Body',
        approved: false,
      }, { dataDir, sandbox }),
      (e) => e.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.sendCalls, before);

    const wrongKey = 'key-wrong-secret-leak-888';
    const wrongB64 = Buffer.from('api:' + wrongKey).toString('base64');
    process.env.MAILGUN_API_KEY = wrongKey;
    let caught = null;
    try {
      await tool.handler({ action: 'list_domains', api_base: mock.apiBase }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes(wrongKey), 'API key must be redacted');
    assert.ok(!caught.message.includes(wrongB64), 'Basic auth base64 must be redacted');
  });

  await runCase('W2D16_T2_domain_traversal_and_header_crlf', true, async () => {
    process.env.MAILGUN_API_KEY = API_KEY;
    await assert.rejects(
      () => tool.handler({ action: 'list_events', domain: '../../etc', api_base: mock.apiBase }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_INPUT'
    );
    await assert.rejects(
      () => tool.handler({
        action: 'send_message',
        domain: 'mg.example.com',
        from: 'a@mg.example.com',
        to: ['user@example.com'],
        subject: 'Hi\r\nBcc: evil@x.com',
        text: 'test',
        approved: true,
        api_base: mock.apiBase,
      }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_INPUT'
    );
  });

  await runCase('W2D16_T3_429_and_non_json_502', true, async () => {
    process.env.MAILGUN_API_KEY = API_KEY;
    mock.state.mode = '429';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'list_domains', api_base: mock.apiBase }, { dataDir, sandbox }),
        (e) => e.status === 429 && e.retryable === true
      );
    } finally { mock.state.mode = 'ok'; }

    mock.state.mode = '502_html';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'list_domains', api_base: mock.apiBase }, { dataDir, sandbox }),
        (e) => e.status === 502 && e.retryable === true
      );
    } finally { mock.state.mode = 'ok'; }
  });

  await runCase('sandbox_traversal_rejected', true, async () => {
    await assert.rejects(
      () => tool.handler({ path: '../../etc/passwd' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-mailgun-transactional-mail-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
