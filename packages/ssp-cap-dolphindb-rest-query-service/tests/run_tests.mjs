#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-dolphindb');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const PASS = 'ddb_ephemeral_pass_662211';

function startMock() {
  const state = { loginCalls: 0, expireOnce: false, activeToken: 'tok_v1', lastLength: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};

      if (req.url === '/api/login' && req.method === 'POST') {
        state.loginCalls += 1;
        if (body.password !== PASS) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 1, message: `Bad credentials for ${body.password}` }));
        }
        state.activeToken = `tok_v${state.loginCalls}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, result: [state.activeToken] }));
      }
      if (req.url === '/api/execute' && req.method === 'POST') {
        state.lastLength = body.length;
        if (state.expireOnce) {
          state.expireOnce = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 1, message: 'Token is expired' }));
        }
        if (req.headers.authorization !== `Bearer ${state.activeToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 1, message: 'Unauthorized' }));
        }
        // Raw JSON string with exact 64-bit integer 1735468800123456789 (> 2^53-1)
        const rawJson = '{"code":0,"result":[[{"ts_ns":1735468800123456789,"symbol":"600519.SH"}]]}';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(rawJson);
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, state })));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('W2D28_T1_int64_large_integer_precision_preserved', true, async () => {
    process.env.DOLPHINDB_URL = mock.url;
    process.env.DOLPHINDB_USER = 'readonly';
    process.env.DOLPHINDB_PASSWORD = PASS;

    const res = await tool.handler({ script: 'select ts_ns, symbol from ticks limit 1' }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(res.rows[0].ts_ns, '1735468800123456789', '64-bit int must preserve exact digits without float64 loss');
    assert.equal(res.rows[0].symbol, '600519.SH');
  });

  await runCase('W2D28_T2_expired_token_single_relogin_and_401_redaction', true, async () => {
    const loginsBefore = mock.state.loginCalls;
    mock.state.expireOnce = true;
    const res = await tool.handler({ script: 'select 1' }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(mock.state.loginCalls, loginsBefore + 1, 'Expired token must trigger exactly 1 automatic re-login');

    const badPass = 'wrong_ddb_secret_999';
    process.env.DOLPHINDB_PASSWORD = badPass;
    let caught = null;
    try {
      await tool.handler({ script: 'select 1' }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.ok(!caught.message.includes(badPass), 'DOLPHINDB_PASSWORD must be redacted on 401');
  });

  await runCase('W2D28_T3_limit_clamped_and_bad_server_url', true, async () => {
    process.env.DOLPHINDB_PASSWORD = PASS;
    const res = await tool.handler({ script: 'select * from ticks', limit: 50000 }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(res.clamped_limit, 1000);
    assert.equal(mock.state.lastLength, 1001);

    await assert.rejects(
      () => tool.handler({ url: 'file:///etc/passwd', script: 'select 1' }, { dataDir, sandbox }),
      /only http:\/\/ and https:\/\//i
    );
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
console.log(JSON.stringify({ service_id: 'ssp-cap-dolphindb-rest-query-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
