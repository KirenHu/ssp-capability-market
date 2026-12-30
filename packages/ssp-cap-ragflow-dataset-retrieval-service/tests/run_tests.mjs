#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-ragflow');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const API_KEY = 'ragflow-ephemeral-mock-998877';

function startMock() {
  const state = { mode: 'ok', requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (state.mode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html>502 Bad Gateway</html>');
      }
      if (state.mode === 'code_109' || req.headers.authorization !== `Bearer ${API_KEY}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 109, message: `Authentication error for ${req.headers.authorization || ''}` }));
      }
      if (u.pathname === '/api/v1/datasets' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: [{ id: 'ds-001', name: 'Enterprise KB' }] }));
      }
      if (u.pathname === '/api/v1/datasets/ds-001/documents' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { total: 1, docs: [{ id: 'doc-1', name: 'handbook.pdf' }] } }));
      }
      if (u.pathname === '/api/v1/datasets/ds-001/documents' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: [{ id: 'doc-2', name: 'notes.md' }] }));
      }
      if (u.pathname === '/api/v1/retrieval' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { chunks: [{ document_id: 'doc-1', document_name: 'handbook.pdf', content: 'SLA is 99.95%', similarity: 0.92 }] } }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, message: 'not found' }));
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
  await runCase('e2e_loopback_datasets_documents_retrieve_and_push', false, async () => {
    process.env.RAGFLOW_BASE_URL = mock.baseUrl;
    process.env.RAGFLOW_API_KEY = API_KEY;

    const ds = await tool.handler({ action: 'list_datasets' }, { dataDir, sandbox });
    assert.equal(ds.data[0].id, 'ds-001');

    const docs = await tool.handler({ action: 'list_documents', dataset_id: 'ds-001' }, { dataDir, sandbox });
    assert.equal(docs.data.docs[0].id, 'doc-1');

    const ret = await tool.handler({ action: 'retrieve', dataset_id: 'ds-001', query: 'What is our SLA?' }, { dataDir, sandbox });
    assert.equal(ret.data.chunks[0].document_id, 'doc-1');

    const pushed = await tool.handler({ action: 'push_doc', dataset_id: 'ds-001', title: 'notes.md', content: '# Notes' }, { dataDir, sandbox });
    assert.equal(pushed.data.id, 'doc-2');
  });

  await runCase('W2D18_T1_ragflow_nonzero_code_and_401_redaction', true, async () => {
    const wrongKey = 'ragflow-wrong-secret-xyz';
    process.env.RAGFLOW_API_KEY = wrongKey;
    mock.state.mode = 'code_109';
    let caught = null;
    try {
      await tool.handler({ action: 'list_datasets', base_url: mock.baseUrl }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.mode = 'ok'; }
    assert.ok(caught);
    assert.equal(caught.code, 109);
    assert.ok(!caught.message.includes(wrongKey), 'API key must be redacted');
  });

  await runCase('W2D18_T2_dataset_id_encoding_and_empty_query', true, async () => {
    process.env.RAGFLOW_API_KEY = API_KEY;
    await assert.rejects(
      () => tool.handler({ action: 'list_documents', dataset_id: '../../admin', base_url: mock.baseUrl }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_INPUT'
    );
    await assert.rejects(
      () => tool.handler({ action: 'retrieve', dataset_id: 'ds-001', query: '   ', base_url: mock.baseUrl }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_INPUT'
    );
  });

  await runCase('W2D18_T3_502_html_and_missing_key', true, async () => {
    const before = mock.state.requests;
    delete process.env.RAGFLOW_API_KEY;
    await assert.rejects(
      () => tool.handler({ action: 'list_datasets', base_url: mock.baseUrl }, { dataDir, sandbox }),
      (e) => e.code === 'E_AUTH_MISSING'
    );
    assert.equal(mock.state.requests, before);

    process.env.RAGFLOW_API_KEY = API_KEY;
    mock.state.mode = '502_html';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'list_datasets', base_url: mock.baseUrl }, { dataDir, sandbox }),
        (e) => e.status === 502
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
console.log(JSON.stringify({ service_id: 'ssp-cap-ragflow-dataset-retrieval-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
