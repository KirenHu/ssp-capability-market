#!/usr/bin/env node
/**
 * Offline Loopback Mock Test Suite for ssp-cap-gpustack-cluster-ops
 * Exercises GPUStack v1/v2 API, AES-256-GCM SecretStore tamper detection, and size caps (--network=none safe).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/core/config.js';
import { HttpTransport } from '../src/core/http.js';
import { GpuStackClient } from '../src/core/api.js';
import { SecretStore } from '../src/core/secrets.js';
import { buildModelSpec } from '../src/core/spec.js';
import { normalizeBaseUrl } from '../src/core/site.js';
import { registerSecret } from '../src/core/redact.js';
import { GpuStackError } from '../src/core/errors.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function getDataDir() {
  const idx = process.argv.indexOf('--data');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.SSP_DATA_DIR || '/tmp/gpustack-test-data';
}

function startMockGpuStack() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const apiKey = req.headers['x-api-key'] || '';
    requests.push({ method: req.method, pathname: parsed.pathname, apiKey, bodyText });

    if (parsed.pathname === '/healthz' || parsed.pathname === '/readyz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (parsed.pathname === '/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '2.0.0' }));
      return;
    }

    if (apiKey === 'gpustack_revoked_401_key_secret_999') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `Unauthorized API key: ${apiKey}` }));
      return;
    }

    if (parsed.pathname === '/v2/users/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 1, username: 'ops-admin', is_admin: true }));
      return;
    }

    if (parsed.pathname === '/v1/workers' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{ id: 1, name: 'gpu-node-01', state: 'ready', status: { gpu_devices: [{ name: 'A100-80GB' }] } }],
        pagination: { total: 1, page: 1, perPage: 20 },
      }));
      return;
    }

    if (parsed.pathname === '/v1/models' && req.method === 'GET') {
      if (parsed.searchParams.get('oversized') === '1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const bigStr = 'X'.repeat(90 * 1024);
        res.end(JSON.stringify({ items: [{ id: 99, name: bigStr }], pagination: { total: 1 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{ id: 10, name: 'qwen2.5-72b', backend: 'vllm', replicas: 2, ready_replicas: 2 }],
        pagination: { total: 1, page: 1, perPage: 20 },
      }));
      return;
    }

    if (parsed.pathname === '/v1/models' && req.method === 'POST') {
      const payload = JSON.parse(bodyText || '{}');
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 11, ...payload, state: 'deploying' }));
      return;
    }

    if (parsed.pathname === '/v1/model-instances' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{ id: 101, model_id: 10, state: 'running', worker_name: 'gpu-node-01' }],
        pagination: { total: 1, page: 1, perPage: 20 },
      }));
      return;
    }

    if (parsed.pathname === '/v2/clusters' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{ id: 1, name: 'default-cluster', state: 'ready' }],
        pagination: { total: 1, page: 1, perPage: 20 },
      }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, requests });
    });
  });
}

async function runTests() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = await startMockGpuStack();
  const results = [];

  async function testCase(id, fn) {
    try {
      await fn();
      results.push({ id, passed: true });
    } catch (err) {
      results.push({ id, passed: false, error: err?.stack || String(err) });
    }
  }

  try {
    await testCase('E2E_gpustack_probe_workers_models_deploy_audit', async () => {
      const apiKey = 'gpustack_ephemeral_valid_key_12345';
      const envGs = { ...process.env, GPUSTACK_URL: mock.baseUrl, GPUSTACK_API_KEY: apiKey };

      const probe = JSON.parse(
        (await execFileAsync('node', [CLI_PATH, '--tool', 'gpustack_cluster_inspect', '--data', dataDir, '--input', '{"action":"probe"}'], {
          encoding: 'utf8',
          env: envGs,
        })).stdout
      );
      assert.equal(probe.ok, true);
      assert.equal(probe.data.reachable, true);

      const workers = JSON.parse(
        (await execFileAsync('node', [CLI_PATH, '--tool', 'gpustack_cluster_inspect', '--data', dataDir, '--input', '{"action":"list_workers"}'], {
          encoding: 'utf8',
          env: envGs,
        })).stdout
      );
      assert.equal(workers.ok, true);
      assert.equal(workers.data.items[0].name, 'gpu-node-01');

      const deploy = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'gpustack_model_spec_and_deploy',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({
              action: 'deploy_model',
              allow_writes: true,
              spec: {
                name: 'qwen-test',
                source: 'huggingface',
                huggingfaceRepoId: 'Qwen/Qwen2.5-7B-Instruct',
                replicas: 1,
                backend: 'vllm',
              },
            }),
          ],
          { encoding: 'utf8', env: envGs }
        )).stdout
      );
      assert.equal(deploy.ok, true);
      assert.equal(deploy.result.id, 11);

      const auditFile = path.join(dataDir, 'gpustack', 'audit.log');
      assert.ok(fs.existsSync(auditFile), 'Audit log must live strictly inside --data/gpustack');
      const auditText = fs.readFileSync(auditFile, 'utf8');
      assert.ok(!auditText.includes(apiKey), 'Raw API key must never appear in audit log');
    });

    // W2B04_T1: 401 redaction + AES-256-GCM tamper detection
    await testCase('W2B04_T1_api_key_redaction_and_gcm_roundtrip', async () => {
      const badKey = 'gpustack_revoked_401_key_secret_999';
      registerSecret(badKey);
      const gsDir = path.join(dataDir, 'gpustack-gcm-test');
      const rt = createRuntime({ baseUrl: mock.baseUrl, dataDir: gsDir, secretsBackend: 'env' });
      const prevKey = process.env.GPUSTACK_API_KEY;
      process.env.GPUSTACK_API_KEY = badKey;
      try {
        const settings = await rt.resolveSettings();
        const client = new GpuStackClient({ settings, transport: new HttpTransport({ settings, debug: () => {} }) });
        await assert.rejects(
          () => client.list('/v1/models'),
          (err) => {
            assert.ok(err instanceof GpuStackError);
            assert.equal(err.status, 401);
            assert.ok(!err.message.includes(badKey), '401 error must redact GPUSTACK_API_KEY');
            return true;
          }
        );
      } finally {
        if (prevKey === undefined) delete process.env.GPUSTACK_API_KEY;
        else process.env.GPUSTACK_API_KEY = prevKey;
      }

      // AES-256-GCM SecretStore roundtrip & 1-byte auth tag tamper detection
      const store = new SecretStore({ dir: gsDir });
      await store.set('api_key', 'gpustack_gcm_secret_roundtrip_abc');
      assert.equal(await store.get('api_key'), 'gpustack_gcm_secret_roundtrip_abc');

      const credPath = path.join(gsDir, 'credentials.json');
      const doc = JSON.parse(fs.readFileSync(credPath, 'utf8'));
      const entry = doc.entries.api_key;
      const tagBuf = Buffer.from(entry.tag, 'base64');
      tagBuf[0] ^= 0xff;
      entry.tag = tagBuf.toString('base64');
      fs.writeFileSync(credPath, JSON.stringify(doc, null, 2), 'utf8');

      await assert.rejects(
        () => store.get('api_key'),
        (err) => err instanceof GpuStackError
      );
    });

    // W2B04_T2: allow_writes=false blocks deploy_model locally
    await testCase('W2B04_T2_readonly_mutation_permission_gate', async () => {
      const before = mock.requests.length;
      let blocked = false;
      try {
        await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'gpustack_model_spec_and_deploy',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({
              action: 'deploy_model',
              allow_writes: false,
              spec: { name: 'blocked-model', source: 'huggingface', huggingfaceRepoId: 'org/m', replicas: 1 },
            }),
          ],
          { encoding: 'utf8', env: { ...process.env, GPUSTACK_URL: mock.baseUrl, GPUSTACK_API_KEY: 'gpustack_ok' } }
        );
      } catch (err) {
        blocked = String(err.stderr || '').includes('PERMISSION_DENIED');
      }
      assert.equal(blocked, true);
      assert.equal(mock.requests.length, before, 'Zero POST requests should hit mock server when allow_writes=false');
    });

    // W2B04_T3: maxResponseBytes (64KB) cap aborts oversized response cleanly
    await testCase('W2B04_T3_oversized_response_cap', async () => {
      const gsDir = path.join(dataDir, 'gpustack-cap-test');
      const rt = createRuntime({
        baseUrl: mock.baseUrl,
        dataDir: gsDir,
        secretsBackend: 'env',
        maxResponseBytes: 64 * 1024,
      });
      const prevKey = process.env.GPUSTACK_API_KEY;
      process.env.GPUSTACK_API_KEY = 'gpustack_ok_key_123';
      try {
        const settings = await rt.resolveSettings();
        const client = new GpuStackClient({ settings, transport: new HttpTransport({ settings, debug: () => {} }) });
        await assert.rejects(
          () => client.list('/v1/models', { oversized: '1' }),
          (err) => err instanceof GpuStackError && err.code === 'RESPONSE_TOO_LARGE'
        );
      } finally {
        if (prevKey === undefined) delete process.env.GPUSTACK_API_KEY;
        else process.env.GPUSTACK_API_KEY = prevKey;
      }
    });

    // W2B04_T4: negative replicas / NaN gpu_count & file:/// URL scheme rejected
    await testCase('W2B04_T4_invalid_backend_params_and_traversal', async () => {
      assert.throws(
        () => normalizeBaseUrl('file:///etc/passwd'),
        (err) => err instanceof GpuStackError
      );
      assert.throws(
        () => buildModelSpec({ name: 'bad', source: 'huggingface', huggingfaceRepoId: 'org/m', replicas: -3 }),
        (err) => err instanceof GpuStackError && err.code === 'INVALID_ARGS'
      );
      assert.throws(
        () => buildModelSpec({ name: 'bad', source: 'huggingface', huggingfaceRepoId: 'org/m', gpu_count: Number.NaN }),
        (err) => err instanceof GpuStackError && err.code === 'INVALID_ARGS'
      );
    });
  } finally {
    await new Promise((r) => mock.server.close(r));
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(JSON.stringify({ total: results.length, passed, failed, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

runTests().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
