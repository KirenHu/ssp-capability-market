#!/usr/bin/env node
/**
 * Offline Loopback Mock Test Suite for ssp-cap-proxmox-ve-infrastructure-service
 * Exercises /api2/json/* and multipart storage upload via 127.0.0.1 mock server (--network=none safe).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const execFileAsync = promisify(execFile);
import { createTenantSandbox, SandboxError } from '../src/lib/sandbox.mjs';
import { normalizeBaseUrl, PveError, pveRequest, pveStorageUpload, validatePveApiPath } from '../src/core/pve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function getDataDir() {
  const idx = process.argv.indexOf('--data');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.SSP_DATA_DIR || '/tmp/pve-test-data';
}

function startMockPve() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      auth: req.headers.authorization || '',
      contentType: req.headers['content-type'] || '',
      bodyBytes: bodyBuf.length,
    });

    if (parsed.pathname === '/api2/json/auth-error') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `Permission check failed for ${req.headers.authorization || ''}` }));
      return;
    }

    if (parsed.pathname === '/api2/json/bad-gateway') {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end(`<html><body><h1>502 Bad Gateway</h1><p>Upstream error ${req.headers.authorization || ''}</p></body></html>`);
      return;
    }

    if (parsed.pathname === '/api2/json/nodes' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ node: 'pve1', status: 'online', cpu: 0.12, maxcpu: 16 }] }));
      return;
    }

    if (parsed.pathname === '/api2/json/nodes/pve1/qemu' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ vmid: 100, name: 'app-vm-01', status: 'running' }] }));
      return;
    }

    if (parsed.pathname === '/api2/json/cluster/resources' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qemu/100', type: 'qemu', node: 'pve1', status: 'running' }] }));
      return;
    }

    if (parsed.pathname === '/api2/json/nodes/pve1/qemu/100/status/reboot' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: 'UPID:pve1:00001A2B:00010000:67000000:qmreboot:100:root@pam:' }));
      return;
    }

    if (parsed.pathname === '/api2/json/nodes/pve1/storage/local/upload' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: 'UPID:pve1:00002C3D:00020000:67000010:imgcopy:local:root@pam:' }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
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
  const sandbox = createTenantSandbox(dataDir);
  const mock = await startMockPve();
  const token = 'root@pam!ssp=ephemeral_pve_secret_987654';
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
    await testCase('E2E_pve_nodes_qemu_reboot_and_upload', async () => {
      const envPve = { ...process.env, PVE_BASE_URL: mock.baseUrl, PVE_API_TOKEN: token };

      const nodesOut = JSON.parse(
        (await execFileAsync('node', [CLI_PATH, '--tool', 'pve_api_call', '--data', dataDir, '--input', '{"api_path":"/nodes"}'], {
          encoding: 'utf8',
          env: envPve,
        })).stdout
      );
      assert.equal(nodesOut.ok, true);
      assert.equal(nodesOut.data[0].node, 'pve1');

      const rebootOut = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'pve_api_call',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({ method: 'POST', api_path: '/nodes/pve1/qemu/100/status/reboot', approved: true }),
          ],
          { encoding: 'utf8', env: envPve }
        )).stdout
      );
      assert.equal(rebootOut.ok, true);
      assert.ok(String(rebootOut.data).startsWith('UPID:pve1:'));

      // Sandboxed ISO upload
      fs.writeFileSync(path.join(dataDir, 'mini.iso'), Buffer.from('ISO9660_TEST_PAYLOAD'));
      const uploadOut = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'pve_storage_upload',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({ node: 'pve1', storage: 'local', content: 'iso', file_path: 'mini.iso', approved: true }),
          ],
          { encoding: 'utf8', env: envPve }
        )).stdout
      );
      assert.equal(uploadOut.ok, true);
      assert.ok(uploadOut.upid.startsWith('UPID:pve1:'));
    });

    // W2B10_T1: embedded URL credentials rejected before outbound call
    await testCase('W2B10_T1_embedded_url_credentials_rejected', async () => {
      assert.throws(
        () => normalizeBaseUrl('https://root:SuperSecret@127.0.0.1:8006'),
        (err) => {
          assert.ok(err instanceof PveError);
          assert.equal(err.code, 'E_EMBEDDED_CREDENTIALS');
          assert.ok(!err.message.includes('SuperSecret'), 'Embedded password must NOT be echoed');
          return true;
        }
      );
    });

    // W2B10_T2: unapproved write method blocked locally without touching mock server
    await testCase('W2B10_T2_unapproved_write_method_blocked', async () => {
      const beforeCount = mock.requests.length;
      let errStderr = '';
      let exitedNonZero = false;
      try {
        await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'pve_api_call',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({ method: 'DELETE', api_path: '/nodes/pve1/qemu/100', approved: false }),
          ],
          { encoding: 'utf8', env: { ...process.env, PVE_BASE_URL: mock.baseUrl, PVE_API_TOKEN: token } }
        );
      } catch (err) {
        exitedNonZero = true;
        errStderr = String(err.stderr || err.message || '');
      }
      assert.equal(exitedNonZero, true);
      assert.ok(errStderr.includes('E_APPROVAL_REQUIRED'));
      assert.equal(mock.requests.length, beforeCount, 'Mock PVE server must not be contacted when approved=false');
    });

    // W2B10_T3: 401 & non-JSON 502 HTML redact PVEAPIToken cleanly without JSON crash
    await testCase('W2B10_T3_401_ticket_error_redacts_token_and_malformed_json', async () => {
      await assert.rejects(
        () => pveRequest({ baseUrl: mock.baseUrl, method: 'GET', apiPath: '/auth-error', token }),
        (err) => {
          assert.ok(err instanceof PveError);
          assert.equal(err.status, 401);
          assert.ok(!err.message.includes('ephemeral_pve_secret_987654'), 'Secret must be redacted on 401');
          assert.ok(err.message.includes('[REDACTED]'));
          return true;
        }
      );

      await assert.rejects(
        () => pveRequest({ baseUrl: mock.baseUrl, method: 'GET', apiPath: '/bad-gateway', token }),
        (err) => {
          assert.ok(err instanceof PveError);
          assert.equal(err.status, 502);
          assert.ok(!err.message.includes('ephemeral_pve_secret_987654'), 'Secret must be redacted on 502 HTML');
          assert.ok(err.message.includes('502 Bad Gateway'));
          return true;
        }
      );
    });

    // W2B10_T4: storage upload path traversal & api_path injection blocked
    await testCase('W2B10_T4_storage_upload_path_traversal_and_api_path_injection', async () => {
      assert.throws(
        () => validatePveApiPath('../../etc/shadow'),
        (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
      );
      assert.throws(
        () => validatePveApiPath('/../etc/passwd'),
        (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
      );
      await assert.rejects(
        () => pveStorageUpload({
          baseUrl: mock.baseUrl,
          node: 'pve1',
          storage: 'local',
          content: 'iso',
          filePath: '../../etc/passwd',
          token,
          sandbox,
        }),
        (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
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
