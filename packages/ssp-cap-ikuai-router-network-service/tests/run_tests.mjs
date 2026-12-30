#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-ikuai');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const PASS = 'ikuai_ephemeral_pass_7788';
const PASS_MD5 = crypto.createHash('md5').update(PASS, 'utf8').digest('hex');

function startMock() {
  const state = { mode: 'ok', callCount: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      if (state.mode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html>Bad Gateway</html>');
      }
      if (req.url === '/Action/login') {
        if (state.mode === 'fail_login' || body.passwd !== PASS_MD5) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ Result: 10001, ErrMsg: `passwd error ${body.passwd || ''}` }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': ['sess_key=mock_sess_01; Path=/'] });
        return res.end(JSON.stringify({ code: 0, Result: 10000, message: 'OK' }));
      }
      if (req.url === '/Action/call') {
        state.callCount += 1;
        if (!String(req.headers.cookie || '').includes('sess_key=mock_sess_01')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 1008, message: '会话已过期' }));
        }
        if (body.func_name === 'homepage') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 0, results: { sysstat: { cpu: ['12%'], verinfo: { verstring: '4.0.311' } } } }));
        }
        if (body.func_name === 'monitor_lanip') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 0, results: { total: 1, data: [{ ip_addr_int: 0xc0a8010a, mac: 'aa:bb:cc:dd:ee:ff', hostname: 'nas-01' }] } }));
        }
        if (body.func_name === 'dhcp_static') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 0, results: { total: 1, data: [{ ip_addr: '192.168.1.10', static_status: 1 }] } }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, results: { data: [] } }));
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
  await runCase('e2e_loopback_ikuai_login_status_devices_dhcp', false, async () => {
    process.env.IKUAI_URL = mock.url;
    process.env.IKUAI_USERNAME = 'admin';
    process.env.IKUAI_PASSWORD = PASS;
    process.env.IKUAI_ALLOW_WRITES = '0';

    const st = await tool.handler({ action: 'status' }, { dataDir, sandbox });
    assert.equal(st.ok, true);
    assert.equal(st.data.sysstat.verinfo.verstring, '4.0.311');

    const devs = await tool.handler({ action: 'online_devices', limit: 20 }, { dataDir, sandbox });
    assert.equal(devs.data.data[0].ip_addr, '192.168.1.10');

    const dhcp = await tool.handler({ action: 'dhcp_bindings', limit: 20 }, { dataDir, sandbox });
    assert.equal(dhcp.data.func_name, 'dhcp_static');
  });

  await runCase('W2D06_T1_login_fail_no_password_or_md5_leak', true, async () => {
    const wrongPass = 'wrong_secret_pass_999';
    const wrongMd5 = crypto.createHash('md5').update(wrongPass, 'utf8').digest('hex');
    process.env.IKUAI_PASSWORD = wrongPass;
    mock.state.mode = 'fail_login';
    let caught = null;
    try {
      await tool.handler({ action: 'status', url: mock.url }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.mode = 'ok'; }
    assert.ok(caught);
    assert.equal(caught.code, 'E_IKUAI_AUTH');
    assert.ok(!caught.message.includes(wrongPass), 'Raw password must not leak');
    assert.ok(!caught.message.includes(wrongMd5), 'MD5 hash must not leak');
  });

  await runCase('W2D06_T2_write_action_blocked_when_readonly', true, async () => {
    const before = mock.state.callCount;
    process.env.IKUAI_PASSWORD = PASS;
    process.env.IKUAI_ALLOW_WRITES = '0';
    await assert.rejects(
      () => tool.handler({ action: 'del', url: mock.url }, { dataDir, sandbox }),
      (e) => e.code === 'E_WRITE_BLOCKED'
    );
    assert.equal(mock.state.callCount, before);
  });

  await runCase('W2D06_T3_non_json_router_error_and_bad_url', true, async () => {
    process.env.IKUAI_PASSWORD = PASS;
    await assert.rejects(
      () => tool.handler({ action: 'status', url: 'file:///etc/passwd' }, { dataDir, sandbox }),
      /http\/https/i
    );
    mock.state.mode = '502_html';
    try {
      await assert.rejects(
        () => tool.handler({ action: 'status', url: mock.url }, { dataDir, sandbox }),
        /不是 JSON/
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
console.log(JSON.stringify({ service_id: 'ssp-cap-ikuai-router-network-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
