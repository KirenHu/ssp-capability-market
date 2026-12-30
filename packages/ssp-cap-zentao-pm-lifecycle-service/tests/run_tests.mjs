#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-zentao');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const MOCK_TOKEN = 'zt_ephemeral_token_secret_884422';

function startMockZentao() {
  const state = { force401: false, force502: false, createdBugs: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://127.0.0.1');

      if (u.searchParams.get('mode') === 'getconfig') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ version: '22.5', requestType: 'PATH_INFO', sessionName: 'zentaosid' }));
      }
      if (state.force502) {
        state.force502 = false;
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html><body>Fatal error: Uncaught Error in /opt/zentao/index.php</body></html>');
      }

      if (state.force401 || req.headers.token !== MOCK_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Unauthorized token ${req.headers.token || ''}` }));
      }

      if ((u.pathname === '/api.php/v1/products' || u.pathname === '/api.php/v2/products') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ page: 1, total: 1, limit: 20, pager: { pageID: 1, recPerPage: 20, recTotal: 1 }, products: [{ id: 101, name: 'SSP Core Platform', status: 'normal' }] }));
      }

      if ((u.pathname === '/api.php/v1/products/101/bugs' || u.pathname === '/api.php/v2/products/101/bugs' || u.pathname === '/api.php/v2/bugs') && req.method === 'POST') {
        const b = bodyStr ? JSON.parse(bodyStr) : {};
        const bug = { id: 5001, product: 101, title: b.title || 'Untitled', severity: b.severity || 3 };
        state.createdBugs.push(bug);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(bug));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `not found: ${u.pathname}` }));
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

const mock = await startMockZentao();
try {
  // Write isolated <dataDir>/zentao.json for zentao-cli@0.5.3
  const profileKey = `ops@${mock.baseUrl}`;
  fs.writeFileSync(
    path.join(dataDir, 'zentao.json'),
    JSON.stringify(
      {
        currentProfile: profileKey,
        profiles: [
          {
            name: profileKey,
            account: 'ops',
            server: mock.baseUrl,
            token: MOCK_TOKEN,
            user: { account: 'ops', realname: 'SSP Ops' },
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  await runCase('e2e_loopback_zentao_cli_product_list_and_bug_create', false, async () => {
    const prod = await tool.handler({ module: 'product', action: 'list' }, { dataDir, sandbox });
    assert.equal(prod.ok, true, `product list failed: ${JSON.stringify(prod)}`);
    const rows = Array.isArray(prod.data) ? prod.data : prod.data?.products || [];
    assert.ok(rows.length >= 1 && rows[0].id === 101);

    const created = await tool.handler(
      { module: 'bug', action: 'create', args: { fields: { product: 101, title: 'Offline CLI Bug', severity: 2, openedBuild: ['trunk'] } } },
      { dataDir, sandbox }
    );
    assert.equal(created.ok, true, `bug create failed: ${JSON.stringify(created)}`);
    assert.equal(mock.state.createdBugs.length, 1);
  });

  await runCase('W2B12_T1_dompurify_client_absent_and_config_isolated', true, async () => {
    assert.equal(fs.existsSync(path.join(PKG_ROOT, 'src', 'core', 'lib', 'client.js')), false, 'lib/client.js (DOMPurify) MUST be permanently absent');
    const st = await tool.handler({ module: 'auth', action: 'status' }, { dataDir, sandbox });
    assert.equal(st.ok, true);
    assert.equal(st.data.configured, true);
    assert.equal(st.data.config_rel_path, 'zentao.json');
    assert.equal(st.data.bundled_cli_ready, true);
  });

  await runCase('W2B12_T2_auth_401_token_expired_no_leak', true, async () => {
    mock.state.force401 = true;
    try {
      const res = await tool.handler({ module: 'product', action: 'list' }, { dataDir, sandbox });
      assert.equal(res.ok, false);
      assert.ok(res.error && res.error.message);
      assert.ok(!JSON.stringify(res).includes(MOCK_TOKEN), 'ZenTao token must never leak in 401 error envelope');
    } finally {
      mock.state.force401 = false;
    }
  });

  await runCase('W2B12_T3_cli_arg_injection_blocked', true, async () => {
    await assert.rejects(
      () => tool.handler({ module: 'product;rm -rf /', action: 'list' }, { dataDir, sandbox }),
      (err) => err.code === 'E_ARG_INJECTION'
    );
    await assert.rejects(
      () => tool.handler({ module: 'product', action: 'list', args: { search: '--config=/etc/passwd' } }, { dataDir, sandbox }),
      (err) => err.code === 'E_ARG_INJECTION'
    );
  });

  await runCase('W2B12_T4_malformed_non_json_502_body', true, async () => {
    mock.state.force502 = true;
    const res = await tool.handler({ module: 'product', action: 'list' }, { dataDir, sandbox });
    assert.equal(res.ok, false);
    assert.ok(res.error && res.error.code);
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-zentao-pm-lifecycle-service',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
