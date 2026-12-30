#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-llm-inf');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

function startMock() {
  const state = { mode: 'ok' };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (state.mode === 'unhealthy') {
        if (req.url === '/health') { res.writeHead(503); return res.end('starting'); }
        if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{not-valid-json'); }
      }
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok' }));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5-7b', object: 'model' }] }));
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] }));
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
  await runCase('e2e_loopback_health_backends_risk_netpolicy_registry', false, async () => {
    const backends = await tool.handler({ action: 'list_backends' }, { dataDir, sandbox });
    assert.equal(backends.ok, true);
    assert.ok(backends.data.backends.length >= 1);

    const hc = await tool.handler({ action: 'health_check', endpoint_url: mock.url, model_name: 'qwen2.5-7b' }, { dataDir, sandbox });
    assert.equal(hc.ok, true);
    assert.equal(hc.data.healthy, true);

    const risk = await tool.handler({ action: 'evaluate_risk', config: { maxMemRatio: 0.85, port: 8100 } }, { dataDir, sandbox });
    assert.equal(risk.data.policy_passed, true);

    const np = await tool.handler({ action: 'check_netpolicy', endpoint_url: mock.url }, { dataDir, sandbox });
    assert.equal(np.ok, true);

    const reg = await tool.handler({ action: 'list_registry' }, { dataDir, sandbox });
    assert.equal(reg.ok, true);
    assert.ok(fs.existsSync(path.join(dataDir, reg.data.registry_file)));
  });

  await runCase('W2D07_T1_health_probe_503_and_timeout_degrade', true, async () => {
    mock.state.mode = 'unhealthy';
    try {
      const hc = await tool.handler({ action: 'health_check', endpoint_url: mock.url, model_name: 'qwen2.5-7b', config: { timeoutMs: 1000 } }, { dataDir, sandbox });
      assert.equal(hc.ok, true);
      assert.equal(hc.data.healthy, false);
      assert.equal(hc.data.failed_stage, 'health');
      const modelsCheck = hc.data.checks.find((c) => c.stage === 'models');
      assert.equal(modelsCheck.ok, false);
      assert.equal(modelsCheck.json_valid, false);
    } finally { mock.state.mode = 'ok'; }
  });

  await runCase('W2D07_T2_netpolicy_and_risk_gate_blocks_unsafe_config', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'evaluate_risk', config: { maxMemRatio: 1.5, port: 80 } }, { dataDir, sandbox }),
      (e) => e.code === 'E_POLICY_VIOLATION'
    );
    await assert.rejects(
      () => tool.handler({ action: 'check_netpolicy', endpoint_url: 'file:///etc/passwd' }, { dataDir, sandbox }),
      (e) => e.code === 'E_POLICY_VIOLATION'
    );
  });

  await runCase('W2D07_T3_registry_path_traversal_isolated_to_data', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'list_registry', model_path: '../../etc/passwd' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-llm-inference-endpoint-deployer', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
