#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-dokploy');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const API_KEY = 'dk_ephemeral_secret_884422';

function startMock() {
  const state = { mode: 'ok', deployCalls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const u = new URL(req.url, 'http://127.0.0.1');

      if (state.mode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html><body><h1>502 Bad Gateway</h1></body></html>');
      }
      if (state.mode === '401_echo' || req.headers['x-api-key'] !== API_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: `Unauthorized key ${req.headers['x-api-key'] || ''}` }));
      }
      if (u.pathname === '/api/project.all') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify([{
          projectId: 'proj-1',
          name: 'ERP Core',
          environments: [{ name: 'prod', applications: [{ applicationId: 'app-1', name: 'api-gw', appName: 'api-gw', applicationStatus: 'done' }] }],
        }]));
      }
      if (u.pathname === '/api/application.one') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ applicationId: u.searchParams.get('applicationId'), name: 'api-gw', status: 'done' }));
      }
      if (u.pathname === '/api/deployment.all') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify([{ deploymentId: 'dep-991', status: 'done', title: 'Release 1.2.0', createdAt: '2026-12-20T08:00:00Z' }]));
      }
      if ((u.pathname === '/api/application.deploy' || u.pathname === '/api/application.redeploy') && req.method === 'POST') {
        state.deployCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ queued: true, applicationId: body.applicationId, message: 'Build queued' }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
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
  await runCase('e2e_loopback_projects_deployments_and_approved_deploy', false, async () => {
    process.env.DOKPLOY_URL = mock.baseUrl;
    process.env.DOKPLOY_API_KEY = API_KEY;
    const p = await tool.handler({ action: 'list_projects' }, { dataDir, sandbox });
    assert.equal(p.ok, true);
    assert.equal(p.data.flattened_apps.length, 1);
    assert.equal(p.data.flattened_apps[0].id, 'app-1');

    const one = await tool.handler({ action: 'get_application', application_id: 'app-1' }, { dataDir, sandbox });
    assert.equal(one.data.applicationId, 'app-1');

    const deps = await tool.handler({ action: 'list_deployments', application_id: 'app-1' }, { dataDir, sandbox });
    assert.equal(deps.data[0].deploymentId, 'dep-991');

    const dep = await tool.handler({ action: 'deploy', application_id: 'app-1', approved: true }, { dataDir, sandbox });
    assert.equal(dep.data.queued, true);
    assert.ok(fs.existsSync(path.join(dataDir, 'dokploy.log')));
  });

  await runCase('W2D03_T1_homedir_agents_file_ignored_and_401_redacted', true, async () => {
    const hostAgentsFile = path.join(os.homedir(), '.agents', 'dokploy.json');
    const existedBefore = fs.existsSync(hostAgentsFile);
    process.env.DOKPLOY_URL = mock.baseUrl;
    process.env.DOKPLOY_API_KEY = 'dk_leaked_secret_xyz999';
    mock.state.mode = '401_echo';
    let caught = null;
    try {
      await tool.handler({ action: 'list_projects' }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.mode = 'ok'; }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes('dk_leaked_secret_xyz999'), 'API key must be redacted');
    assert.equal(fs.existsSync(hostAgentsFile), existedBefore, 'Must never touch ~/.agents/dokploy.json');
  });

  await runCase('W2D03_T2_unapproved_deploy_blocked', true, async () => {
    const before = mock.state.deployCalls;
    process.env.DOKPLOY_URL = mock.baseUrl;
    process.env.DOKPLOY_API_KEY = API_KEY;
    await assert.rejects(
      () => tool.handler({ action: 'deploy', application_id: 'app-1', approved: false }, { dataDir, sandbox }),
      (e) => e.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.deployCalls, before);
  });

  await runCase('W2D03_T3_malformed_url_and_non_json_502', true, async () => {
    process.env.DOKPLOY_API_KEY = API_KEY;
    await assert.rejects(
      () => tool.handler({ action: 'list_projects', base_url: 'file:///etc/passwd' }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_URL'
    );
    mock.state.mode = '502_html';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'list_projects', base_url: mock.baseUrl }, { dataDir, sandbox }),
        (e) => e.status === 502 && e.code === 'DOKPLOY_HTTP'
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
console.log(JSON.stringify({ service_id: 'ssp-cap-dokploy-paas-deployment-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
