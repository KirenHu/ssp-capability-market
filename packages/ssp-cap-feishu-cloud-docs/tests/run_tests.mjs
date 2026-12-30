#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { validateFeishuBaseUrl } from '../src/core/lib/client.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-feishu');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const SECRET = 'sec_ephemeral_mock_9f8a7b6c5d';
const TOKEN = 't-mock_tenant_token_abc123xyz';

function startMockFeishu() {
  let state = { failAuth: false, rateLimitNext: false, tokenCalls: 0, docs: new Map() };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const u = new URL(req.url, 'http://127.0.0.1');

      if (u.pathname === '/open-apis/auth/v3/tenant_access_token/internal' && req.method === 'POST') {
        state.tokenCalls += 1;
        if (state.failAuth || body.app_secret !== SECRET) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 10003, msg: `invalid secret ${body.app_secret || ''}` }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, tenant_access_token: TOKEN, expire: 7200 }));
      }

      if (state.rateLimitNext) {
        state.rateLimitNext = false;
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        return res.end(JSON.stringify({ msg: 'rate limited' }));
      }

      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 99991663, msg: `invalid token ${req.headers.authorization || ''}` }));
      }

      if (u.pathname === '/open-apis/docx/v1/documents' && req.method === 'POST') {
        const docId = 'doxcnMock001';
        state.docs.set(docId, { title: body.title, blocks: [] });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { document: { document_id: docId, revision_id: 1 } } }));
      }
      if (u.pathname === '/open-apis/tenant/v2/tenant/query') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { tenant: { domain: 'mock.feishu.cn' } } }));
      }
      if (u.pathname === '/open-apis/docx/v1/documents/doxcnMock001/blocks/doxcnMock001/children' && req.method === 'POST') {
        const doc = state.docs.get('doxcnMock001');
        doc.blocks.push(...(body.children || []));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { children: body.children || [] } }));
      }
      if (u.pathname === '/open-apis/docx/v1/documents/doxcnMock001/raw_content') {
        const doc = state.docs.get('doxcnMock001');
        const content = (doc?.blocks || []).map((b) => b.text?.elements?.[0]?.text_run?.content || '').join('\n');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { content } }));
      }
      if (u.pathname === '/open-apis/wiki/v2/spaces/get_node') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { node: { node_token: u.searchParams.get('token'), obj_token: 'doxcnMock001', obj_type: 'docx' } } }));
      }
      if (u.pathname === '/open-apis/bitable/v1/apps/bascnMock1/tables') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { items: [{ table_id: 'tbl001', name: 'Orders' }] } }));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: 'not found' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, state });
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

const mock = await startMockFeishu();
try {
  await runCase('e2e_loopback_docx_wiki_and_bitable', false, async () => {
    process.env.FEISHU_APP_ID = 'cli_mock_01';
    process.env.FEISHU_APP_SECRET = SECRET;
    process.env.FEISHU_BASE_URL = mock.baseUrl;

    const created = await tools.feishu_docx_and_wiki_ops.handler(
      { action: 'create_document', title: 'Q4 Report', blocks: [{ text: 'Revenue +18%' }] },
      { dataDir, sandbox }
    );
    assert.equal(created.ok, true);
    assert.equal(created.data.document_id, 'doxcnMock001');
    assert.equal(created.data.url, 'https://mock.feishu.cn/docx/doxcnMock001');

    const read = await tools.feishu_docx_and_wiki_ops.handler(
      { action: 'read_document', document_id: 'doxcnMock001' },
      { dataDir, sandbox }
    );
    assert.ok(read.data.content.includes('Revenue +18%'));

    const wiki = await tools.feishu_docx_and_wiki_ops.handler(
      { action: 'resolve_wiki_node', wiki_token: 'wikcn001' },
      { dataDir, sandbox }
    );
    assert.equal(wiki.data.node.obj_token, 'doxcnMock001');

    const tables = await tools.feishu_bitable_ops.handler(
      { action: 'list_tables', app_token: 'bascnMock1' },
      { dataDir, sandbox }
    );
    assert.equal(tables.data.length, 1);
    assert.equal(tables.data[0].table_id, 'tbl001');
  });

  await runCase('W2B15_T1_token_auth_failure_redacts_app_secret', true, async () => {
    process.env.FEISHU_APP_ID = 'cli_mock_01';
    process.env.FEISHU_APP_SECRET = 'sec_wrong_leak_test_999';
    mock.state.failAuth = true;
    let caught = null;
    try {
      await tools.feishu_docx_and_wiki_ops.handler(
        { action: 'read_document', document_id: 'doxcnMock001', base_url: mock.baseUrl },
        { dataDir, sandbox }
      );
    } catch (err) {
      caught = err;
    } finally {
      mock.state.failAuth = false;
    }
    assert.ok(caught, 'Expected auth failure');
    assert.equal(caught.code, 10003);
    assert.ok(!caught.message.includes('sec_wrong_leak_test_999'), 'Secret must be redacted from error message');
    assert.ok(!JSON.stringify(caught.raw || {}).includes('sec_wrong_leak_test_999'), 'Secret must be redacted from raw payload');
  });

  await runCase('W2B15_T2_configurable_lark_and_ssrf_guard', true, async () => {
    assert.equal(validateFeishuBaseUrl('https://open.larksuite.com'), 'https://open.larksuite.com');
    assert.equal(validateFeishuBaseUrl(mock.baseUrl), mock.baseUrl);
    assert.throws(() => validateFeishuBaseUrl('file:///etc/passwd'), /E_INVALID_URL|Rejected/);
    assert.throws(() => validateFeishuBaseUrl('http://169.254.169.254/latest'), /Rejected/);
    assert.throws(() => validateFeishuBaseUrl('http://evil.example.com'), /Rejected/);
  });

  await runCase('W2B15_T3_png_chart_edge_values_and_path_traversal', true, async () => {
    const res = await tools.feishu_docx_and_wiki_ops.handler(
      {
        action: 'render_chart_png',
        chart_spec: { title: 'EDGE', categories: ['A', 'B', 'C'], values: [0, -15, 0] },
        out_png_path: 'charts/edge.png',
      },
      { dataDir, sandbox }
    );
    assert.equal(res.ok, true);
    assert.equal(res.data.clamped_negative_values, 1);
    const pngBytes = fs.readFileSync(path.join(dataDir, res.data.out_png_path));
    assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    await assert.rejects(
      () =>
        tools.feishu_docx_and_wiki_ops.handler(
          { action: 'render_chart_png', chart_spec: { values: [1] }, out_png_path: '../../evil.png' },
          { dataDir, sandbox }
        ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2B15_T4_missing_credentials_and_429_rate_limit', true, async () => {
    const beforeCalls = mock.state.tokenCalls;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
    await assert.rejects(
      () =>
        tools.feishu_docx_and_wiki_ops.handler(
          { action: 'read_document', document_id: 'doxcnMock001', base_url: mock.baseUrl },
          { dataDir, sandbox }
        ),
      /not configured/i
    );
    assert.equal(mock.state.tokenCalls, beforeCalls, 'Missing credentials must fail before HTTP call');

    process.env.FEISHU_APP_ID = 'cli_mock_01';
    process.env.FEISHU_APP_SECRET = SECRET;
    mock.state.rateLimitNext = true;
    await assert.rejects(
      () =>
        tools.feishu_docx_and_wiki_ops.handler(
          { action: 'read_document', document_id: 'doxcnMock001', base_url: mock.baseUrl },
          { dataDir, sandbox }
        ),
      (err) => err.status === 429 && err.retryable === true
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-feishu-cloud-docs',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
