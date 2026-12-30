#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-huaweicloud');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const AK = 'AK_EPHEMERAL_MOCK_001';
const SK = 'sk_secret_999_do_not_leak';
const PROJ = 'proj_mock_cn_north_4';

function startMock() {
  const state = { mode: 'ok', deployCalls: 0, lastAuthHeader: '' };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      state.lastAuthHeader = String(req.headers.authorization || '');

      if (state.mode === '401_echo') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error_msg: `Auth rejected for secret ${SK}` }));
      }
      if (!state.lastAuthHeader.startsWith(`SDK-HMAC-SHA256 Access=${AK}`)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error_msg: 'Missing SDK-HMAC-SHA256 signature' }));
      }
      if (req.url === `/v1/${PROJ}/stacks` && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ stacks: [{ stack_id: 'stk-001', stack_name: 'prod-vpc', status: 'DEPLOYMENT_COMPLETE' }] }));
      }
      if (req.url === `/v1/${PROJ}/stacks` && req.method === 'POST') {
        state.deployCalls += 1;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ stack_id: 'stk-002', stack_name: body.stack_name }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error_msg: 'not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, endpoint: `http://127.0.0.1:${server.address().port}`, state })));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('e2e_hcl2_parse_zip_pack_and_signed_rfs_deploy', false, async () => {
    const ws = path.join(dataDir, 'vpc-stack');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'main.tf'), `
resource "huaweicloud_vpc" "prod" {
  name = "prod-vpc"
  cidr = "10.0.0.0/16"
}
resource "huaweicloud_vpc_subnet" "app" {
  name   = "app-subnet"
  vpc_id = "\${huaweicloud_vpc.prod.id}"
}
`);
    const parsed = await tool.handler({ action: 'parse_hcl', workspace_dir: 'vpc-stack' }, { dataDir, sandbox });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.resource_count, 2);
    assert.deepEqual(parsed.data.jsonpath_result, ['huaweicloud_vpc', 'huaweicloud_vpc_subnet']);
    assert.deepEqual(parsed.data.resources[1].references, ['huaweicloud_vpc.prod']);

    const packed = await tool.handler({ action: 'package_artifact', workspace_dir: 'vpc-stack', stack_name: 'prod-vpc' }, { dataDir, sandbox });
    assert.equal(packed.ok, true);
    assert.ok(fs.existsSync(path.join(dataDir, packed.data.zip_path)));
    assert.ok(packed.data.bytes > 50);

    process.env.HUAWEICLOUD_AK = AK;
    process.env.HUAWEICLOUD_SK = SK;
    process.env.HUAWEICLOUD_PROJECT_ID = PROJ;
    process.env.HUAWEICLOUD_RFS_ENDPOINT = mock.endpoint;

    const stacks = await tool.handler({ action: 'list_stacks' }, { dataDir, sandbox });
    assert.equal(stacks.data.stacks[0].stack_id, 'stk-001');
    assert.ok(mock.state.lastAuthHeader.includes('SDK-HMAC-SHA256'));

    const dep = await tool.handler({ action: 'deploy_stack', stack_name: 'prod-vpc', approved: true }, { dataDir, sandbox });
    assert.equal(dep.data.stack_id, 'stk-002');
  });

  await runCase('W2D05_T1_hcl_syntax_error_and_unapproved_deploy', true, async () => {
    const badWs = path.join(dataDir, 'bad-hcl');
    fs.mkdirSync(badWs, { recursive: true });
    fs.writeFileSync(path.join(badWs, 'broken.tf'), 'resource "huaweicloud_vpc" {');
    await assert.rejects(
      () => tool.handler({ action: 'parse_hcl', workspace_dir: 'bad-hcl' }, { dataDir, sandbox }),
      /not valid HCL|could not be parsed/i
    );
    const before = mock.state.deployCalls;
    await assert.rejects(
      () => tool.handler({ action: 'deploy_stack', stack_name: 'prod-vpc', approved: false }, { dataDir, sandbox }),
      (e) => e.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.deployCalls, before);
  });

  await runCase('W2D05_T2_workspace_traversal_and_zip_slip', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'parse_hcl', workspace_dir: '../../etc' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const symWs = path.join(dataDir, 'sym-ws');
    fs.mkdirSync(symWs, { recursive: true });
    const linkPath = path.join(symWs, 'leak.tf');
    try { fs.unlinkSync(linkPath); } catch {}
    fs.symlinkSync('/etc/passwd', linkPath);
    await assert.rejects(
      () => tool.handler({ action: 'package_artifact', workspace_dir: 'sym-ws', stack_name: 'evil-zip' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2D05_T3_401_sk_redaction_and_no_host_cred_store', true, async () => {
    process.env.HUAWEICLOUD_AK = AK;
    process.env.HUAWEICLOUD_SK = SK;
    process.env.HUAWEICLOUD_PROJECT_ID = PROJ;
    process.env.HUAWEICLOUD_RFS_ENDPOINT = mock.endpoint;
    mock.state.mode = '401_echo';
    let caught = null;
    try {
      await tool.handler({ action: 'list_stacks' }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.mode = 'ok'; }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes(SK), 'HUAWEICLOUD_SK must be redacted from error message');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-huaweicloud-iac-deploy', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
