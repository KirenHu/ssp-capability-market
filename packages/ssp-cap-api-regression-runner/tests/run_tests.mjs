#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-apirunner');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

function startMockApi() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/auth/login' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ token: 'tok_ephemeral_login_123' }));
      }
      if (u.pathname === '/api/items' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ id: 1, name: 'Widget' }] }));
      }
      if (u.pathname === '/api/error-500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'boom' }));
      }
      if (u.pathname === '/api/xss') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<div><script>alert(1)</script></div>');
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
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

const mock = await startMockApi();
try {
  await runCase('e2e_loopback_request_and_contract_export', false, async () => {
    const reqRes = await tools.api_regression_run_suite.handler(
      {
        action: 'run_request',
        request: {
          name: 'List Items',
          method: 'GET',
          url: `${mock.baseUrl}/api/items`,
          assertions: [{ type: 'status', op: 'eq', expected: 200 }],
        },
      },
      { dataDir, sandbox }
    );
    assert.equal(reqRes.ok, true);
    assert.equal(reqRes.data.status, 200);
    assert.equal(reqRes.data.assertions.passed, true);

    const parsed = await tools.api_regression_run_suite.handler(
      { action: 'parse_curl', curl_command: `curl -X POST "${mock.baseUrl}/auth/login" -H "Content-Type: application/json" -d '{"u":"a"}'` },
      { dataDir, sandbox }
    );
    assert.equal(parsed.data.parsed.method, 'POST');
  });

  await runCase('W2D02_T1_chained_flow_assertion_failure_and_secret_redaction', true, async () => {
    const suiteRes = await tools.api_regression_run_suite.handler(
      {
        action: 'run_suite',
        suite_id: 'chained-fail-flow',
        requests_seed: [
          {
            name: 'Login',
            method: 'POST',
            url: `${mock.baseUrl}/auth/login`,
            body: { mode: 'json', text: '{"user":"demo"}' },
            assertions: [{ type: 'status', op: 'eq', expected: 200 }],
          },
          {
            name: 'Failing Endpoint',
            method: 'GET',
            url: `${mock.baseUrl}/api/error-500`,
            assertions: [{ type: 'status', op: 'eq', expected: 200 }],
          },
        ],
      },
      { dataDir, sandbox }
    );
    assert.equal(suiteRes.ok, true);
    assert.equal(suiteRes.data.run.status, 'failed');

    const exp = await tools.api_regression_run_suite.handler(
      {
        action: 'export_workspace',
        seed_env_variables: [{ key: 'API_TOKEN', value: 'tok_secret_777', secret: true, enabled: true }],
        out_path: 'exports/workspace.json',
      },
      { dataDir, sandbox }
    );
    const exportedText = fs.readFileSync(path.join(dataDir, 'exports/workspace.json'), 'utf8');
    assert.ok(!exportedText.includes('tok_secret_777'), 'Secret variable must be redacted on workspace export');
  });

  await runCase('W2D02_T2_malformed_curl_and_ssrf_scheme', true, async () => {
    await assert.rejects(
      () => tools.api_regression_run_suite.handler({ action: 'parse_curl', curl_command: `curl 'https://example.com -H "Auth: x` }, { dataDir, sandbox }),
      (err) => err.code === 'E_MALFORMED_CURL' || /unclosed|quote/i.test(err.message)
    );
    await assert.rejects(
      () => tools.api_regression_run_suite.handler({ action: 'run_request', request: { method: 'GET', url: 'file:///etc/passwd' } }, { dataDir, sandbox }),
      /http|protocol|scheme|url/i
    );
  });

  await runCase('W2D02_T3_report_html_xss_and_out_path_traversal', true, async () => {
    const res = await tools.api_regression_run_suite.handler(
      {
        action: 'run_request',
        request: { name: 'XSS Body <script>alert(1)</script>', method: 'GET', url: `${mock.baseUrl}/api/xss` },
        out_path: 'reports/xss.html',
      },
      { dataDir, sandbox }
    );
    assert.equal(res.data.report_path, 'reports/xss.html');
    const html = fs.readFileSync(path.join(dataDir, 'reports/xss.html'), 'utf8');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'Raw <script> tag must be escaped in HTML report');

    await assert.rejects(
      () => tools.api_regression_run_suite.handler(
        { action: 'export_contract', out_path: '../../escape.md' },
        { dataDir, sandbox }
      ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-api-regression-runner', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
