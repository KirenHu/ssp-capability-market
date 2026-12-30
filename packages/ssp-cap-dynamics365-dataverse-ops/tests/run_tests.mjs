#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { DataverseClient, setDataWriteResolver, setDataReadResolver, setMetadataReadResolver } from '../src/core/lib/client.js';
import { forgetToken, getAccessToken } from '../src/core/lib/auth.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-d365');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const TENANT = '00000000-0000-0000-0000-000000000001';
const CLIENT_ID = 'client-d365-mock';
const CLIENT_SECRET = 'd365_ephemeral_secret_never_leak_9911';
const ACCESS_TOKEN = 'eyJ_mock_dataverse_token_12345';

function startMockDataverse() {
  const state = { tokenPosts: 0, retry429Once: false, return500: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://127.0.0.1');

      if (u.pathname === `/${TENANT}/oauth2/v2.0/token` && req.method === 'POST') {
        state.tokenPosts += 1;
        const form = new URLSearchParams(bodyStr);
        if (form.get('client_secret') !== CLIENT_SECRET) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_client', error_description: `Bad secret: ${form.get('client_secret')}` }));
        }
        // Slight delay to prove concurrent callers deduplicate into 1 POST
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ token_type: 'Bearer', expires_in: 3600, access_token: ACCESS_TOKEN }));
        }, 30);
        return;
      }

      if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: '0x80040220', message: 'Unauthorized' } }));
      }

      if (state.retry429Once) {
        state.retry429Once = false;
        res.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: '0x80072326', message: 'Throttled' } }));
      }

      if (state.return500) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: '0x80040216', message: 'Unexpected Dataverse platform error' } }));
      }

      if (u.pathname === '/api/data/v9.2/WhoAmI()') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ UserId: 'u-001', OrganizationId: 'org-001' }));
      }
      if (u.pathname === '/api/data/v9.2/RetrieveVersion') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ Version: '9.2.2601.100' }));
      }
      if (u.pathname === '/api/data/v9.2/EntityDefinitions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ value: [{ LogicalName: 'account', EntitySetName: 'accounts' }] }));
      }
      if (u.pathname.startsWith('/api/data/v9.2/EntityDefinitions(')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ LogicalName: 'account', EntitySetName: 'accounts', PrimaryIdAttribute: 'accountid' }));
      }
      if (u.pathname === '/api/data/v9.2/accounts') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ value: [{ accountid: 'acc-1', name: 'Contoso Ltd' }] }));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: '0x8006088a', message: 'Resource not found' } }));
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

const mock = await startMockDataverse();
try {
  process.env.D365_DEV_TENANT_ID = TENANT;
  process.env.D365_DEV_CLIENT_ID = CLIENT_ID;
  process.env.D365_DEV_CLIENT_SECRET = CLIENT_SECRET;
  process.env.D365_AUTHORITY_URL = mock.baseUrl;

  fs.writeFileSync(
    path.join(dataDir, 'd365.config.json'),
    JSON.stringify({ defaultEnvironment: 'dev', environments: { dev: { url: mock.baseUrl, authorityUrl: mock.baseUrl } } }, null, 2),
    'utf8'
  );

  await runCase('e2e_loopback_entra_oauth2_and_odata_queries', false, async () => {
    const h = await tool.handler({ action: 'health' }, { dataDir, sandbox });
    assert.equal(h.ok, true);
    assert.equal(h.data.whoami.OrganizationId, 'org-001');
    assert.equal(h.data.version, '9.2.2601.100');

    const ents = await tool.handler({ action: 'list_entities' }, { dataDir, sandbox });
    assert.equal(ents.data[0].EntitySetName, 'accounts');

    const q = await tool.handler({ action: 'query_entity', entity_set: 'accounts', select: ['name'], top: 5 }, { dataDir, sandbox });
    assert.equal(q.data.records[0].name, 'Contoso Ltd');

    const c = await tool.handler({ action: 'inspect_contract', entity_set: 'accounts' }, { dataDir, sandbox });
    assert.ok(fs.existsSync(path.join(dataDir, c.data.cached_rel_path)));
  });

  await runCase('W2B20_T1_oauth2_401_and_concurrent_token_dedup', true, async () => {
    forgetToken('dedup_env');
    const badSecret = 'wrong_d365_secret_leak_check_777';
    const badEnv = {
      key: 'bad_env',
      url: mock.baseUrl,
      cloud: 'public',
      authorityUrl: mock.baseUrl,
      tenantId: TENANT,
      clientId: CLIENT_ID,
      clientSecret: badSecret,
    };
    let caught = null;
    try {
      await getAccessToken(badEnv, { force: true });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes(badSecret), 'client_secret must never leak in 401 error');

    const beforePosts = mock.state.tokenPosts;
    const goodEnv = {
      key: 'dedup_env',
      url: mock.baseUrl,
      cloud: 'public',
      authorityUrl: mock.baseUrl,
      tenantId: TENANT,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    };
    const tokens = await Promise.all([
      getAccessToken(goodEnv),
      getAccessToken(goodEnv),
      getAccessToken(goodEnv),
      getAccessToken(goodEnv),
    ]);
    assert.equal(new Set(tokens).size, 1);
    assert.equal(mock.state.tokenPosts - beforePosts, 1, '4 concurrent token requests must deduplicate to 1 POST');
  });

  await runCase('W2B20_T2_odata_write_blocked_by_capability_resolver', true, async () => {
    setMetadataReadResolver(async () => true);
    setDataReadResolver(async () => true);
    setDataWriteResolver(async () => false);
    const client = new DataverseClient({
      key: 'dev',
      url: mock.baseUrl,
      cloud: 'public',
      authorityUrl: mock.baseUrl,
    });
    await assert.rejects(
      () => client.postJson('accounts', { name: 'Unauthorized Insert' }),
      (err) => err.code === 'capability-forbidden'
    );
    await assert.rejects(
      () => client.sendJson('accounts(acc-1)', { method: 'PATCH', body: { name: 'Unauthorized Patch' } }),
      (err) => err.code === 'capability-forbidden'
    );
  });

  await runCase('W2B20_T3_odata_429_retry_and_500_error_code', true, async () => {
    mock.state.retry429Once = true;
    const q = await tool.handler({ action: 'query_entity', entity_set: 'accounts', top: 2 }, { dataDir, sandbox });
    assert.equal(q.ok, true);
    assert.equal(q.data.records[0].accountid, 'acc-1');

    mock.state.return500 = true;
    try {
      const client = new DataverseClient(
        { key: 'dev', url: mock.baseUrl, cloud: 'public', authorityUrl: mock.baseUrl },
        { maxRetries: 0 }
      );
      await assert.rejects(
        () => client.requestJson(client.buildUrl('accounts')),
        (err) => err.status === 500 && err.errorCode === '0x80040216'
      );
    } finally {
      mock.state.return500 = false;
    }
  });

  await runCase('W2B20_T4_entity_set_traversal_and_data_dir_isolation', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'query_entity', entity_set: '../../admin' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    assert.ok(fs.existsSync(path.join(dataDir, 'd365-snapshots', 'contract_accounts.json')));
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-dynamics365-dataverse-ops',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
