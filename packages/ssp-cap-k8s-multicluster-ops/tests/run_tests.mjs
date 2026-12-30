#!/usr/bin/env node
/**
 * Offline Loopback Mock Test Suite for ssp-cap-k8s-multicluster-ops
 * Spins up 127.0.0.1 mock K8s API server + sandboxed mock kubectl executable (--network=none safe).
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
import { KubeError } from '../src/core/errors.js';
import { resolveKubeconfig, resolveKubectl, runKubectl } from '../src/core/kubectl.js';
import { namespaceArg, objectNameArg, resourceArg } from '../src/core/validate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function getDataDir() {
  const idx = process.argv.indexOf('--data');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.SSP_DATA_DIR || '/tmp/k8s-test-data';
}

function startMockKubeApiServer() {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization || '';

    if (auth.includes('revoked_secret_token')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'Status',
        status: 'Failure',
        message: `Unauthorized: rejected ${auth}`,
        reason: 'Unauthorized',
        code: 401,
      }));
      return;
    }

    if (parsed.pathname === '/api/v1/namespaces') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'NamespaceList',
        items: [{ metadata: { name: 'default' } }, { metadata: { name: 'prod' } }],
      }));
      return;
    }

    if (parsed.pathname === '/api/v1/namespaces/prod/pods') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'PodList',
        items: [
          {
            metadata: { name: 'api-server-7f9b', namespace: 'prod' },
            status: { phase: 'Running', podIP: '10.0.1.22' },
          },
        ],
      }));
      return;
    }

    if (parsed.pathname === '/api/v1/namespaces/prod/pods/noisy-pod/log') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const line = '2026-10-01T12:00:00Z INFO noisy pod log payload 0123456789abcdef\n';
      res.end(line.repeat(4200)); // ~268KB > 4096-byte cap
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found', code: 404 }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function writeMockKubectl(binPath) {
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
let kubeconfigPath = '';
const rest = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith('--kubeconfig=')) kubeconfigPath = argv[i].slice('--kubeconfig='.length);
  else rest.push(argv[i]);
}
const raw = fs.readFileSync(kubeconfigPath, 'utf8');
const serverMatch = /server:\\s*(\\S+)/.exec(raw);
const tokenMatch = /token:\\s*(\\S+)/.exec(raw);
const server = serverMatch ? serverMatch[1] : '';
const token = tokenMatch ? tokenMatch[1] : '';
const nsIdx = rest.indexOf('--namespace');
const ns = nsIdx >= 0 ? rest[nsIdx + 1] : 'default';
let url = '';
if (rest[0] === 'get' && rest[1] === 'pods') {
  url = server + '/api/v1/namespaces/' + encodeURIComponent(ns) + '/pods';
} else if (rest[0] === 'get' && rest[1] === 'namespaces') {
  url = server + '/api/v1/namespaces';
} else if (rest[0] === 'logs') {
  url = server + '/api/v1/namespaces/' + encodeURIComponent(ns) + '/pods/' + encodeURIComponent(rest[1]) + '/log';
} else {
  process.stderr.write('unsupported mock kubectl subcommand: ' + rest.join(' ') + '\\n');
  process.exit(1);
}
const resp = await fetch(url, { headers: token ? { authorization: 'Bearer ' + token } : {} });
const body = await resp.text();
if (!resp.ok) {
  process.stderr.write('Error from server (Unauthorized): ' + body + '\\n');
  process.exit(1);
}
process.stdout.write(body);
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
}

function writeKubeconfig(filePath, serverUrl, token) {
  const yaml = [
    'apiVersion: v1',
    'kind: Config',
    'clusters:',
    '- name: mock-cluster',
    '  cluster:',
    `    server: ${serverUrl}`,
    'users:',
    '- name: mock-user',
    '  user:',
    `    token: ${token}`,
    'contexts:',
    '- name: mock-ctx',
    '  context:',
    '    cluster: mock-cluster',
    '    user: mock-user',
    'current-context: mock-ctx',
    '',
  ].join('\n');
  fs.writeFileSync(filePath, yaml, 'utf8');
}

async function runTests() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const mockApi = await startMockKubeApiServer();
  const mockKubectlPath = path.join(dataDir, 'mock-kubectl.mjs');
  writeMockKubectl(mockKubectlPath);
  const goodKubeconfig = path.join(dataDir, 'kubeconfig-good.yaml');
  const badKubeconfig = path.join(dataDir, 'kubeconfig-401.yaml');
  writeKubeconfig(goodKubeconfig, mockApi.baseUrl, 'ephemeral_valid_k8s_token_123');
  writeKubeconfig(badKubeconfig, mockApi.baseUrl, 'revoked_secret_token_99999');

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
    await testCase('E2E_k8s_get_pods_via_loopback_apiserver', async () => {
      const out = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'k8s_validate_and_inspect',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({
              kubeconfig_path: 'kubeconfig-good.yaml',
              kubectl_path: 'mock-kubectl.mjs',
              operation: 'get',
              namespace: 'prod',
              resource: 'pods',
            }),
          ],
          { encoding: 'utf8' }
        )).stdout
      );
      assert.equal(out.ok, true);
      assert.equal(out.data.kind, 'PodList');
      assert.equal(out.data.items[0].metadata.name, 'api-server-7f9b');
    });

    // W2B07_T1: flag injection & invalid resource rejected before spawn
    await testCase('W2B07_T1_flag_injection_and_invalid_resource', async () => {
      assert.throws(() => namespaceArg({ namespace: '--kubeconfig=/etc/shadow' }), (e) => e instanceof KubeError && e.code === 'INVALID_ARGUMENTS');
      assert.throws(() => resourceArg({ resource: 'pods;id' }), (e) => e instanceof KubeError && e.code === 'INVALID_ARGUMENTS');
      assert.throws(() => objectNameArg({ name: '../../secret' }, 'name', { required: true }), (e) => e instanceof KubeError && e.code === 'INVALID_ARGUMENTS');
    });

    // W2B07_T2: ~/.kube/config & ../../etc/passwd rejected strictly
    await testCase('W2B07_T2_kubeconfig_traversal_and_homedir_blocked', async () => {
      assert.throws(
        () => resolveKubeconfig({ kubeconfig: '~/.kube/config' }, sandbox),
        (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
      );
      assert.throws(
        () => resolveKubeconfig({ kubeconfig: '../../etc/passwd' }, sandbox),
        (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
      );
    });

    // W2B07_T3: .cmd wrapper rejected & 256KB pod log clamped to 4096 bytes
    await testCase('W2B07_T3_batch_wrapper_and_output_cap', async () => {
      const fakeCmd = path.join(dataDir, 'fake.cmd');
      fs.writeFileSync(fakeCmd, '@echo off\n', 'utf8');
      assert.throws(
        () => resolveKubectl({ kubectlPath: 'fake.cmd' }, sandbox),
        (e) => e instanceof KubeError && e.code === 'KUBECTL_WRAPPER_UNSUPPORTED'
      );

      const logOut = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'k8s_validate_and_inspect',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({
              kubeconfig_path: 'kubeconfig-good.yaml',
              kubectl_path: 'mock-kubectl.mjs',
              operation: 'logs',
              namespace: 'prod',
              name: 'noisy-pod',
              max_output_bytes: 4096,
            }),
          ],
          { encoding: 'utf8' }
        )).stdout
      );
      assert.equal(logOut.ok, true);
      assert.equal(logOut.truncated, true);
      assert.ok(logOut.total_bytes > 200000);
      assert.ok(Buffer.byteLength(logOut.data, 'utf8') < 6000);
    });

    // W2B07_T4: API server 401 never leaks bearer token in KubeError
    await testCase('W2B07_T4_apiserver_401_403_no_token_leak', async () => {
      await assert.rejects(
        () => runKubectl(
          {
            kubeconfig: 'kubeconfig-401.yaml',
            kubectlPath: 'mock-kubectl.mjs',
            context: '',
            namespace: 'prod',
            timeoutSeconds: 15,
            maxOutputBytes: 65536,
          },
          ['get', 'pods', '--namespace', 'prod', '-o', 'json'],
          { sandbox }
        ),
        (err) => {
          assert.ok(err instanceof KubeError);
          assert.ok(!err.message.includes('revoked_secret_token_99999'), 'Bearer token must be redacted from KubeError');
          assert.ok(!err.stderr.includes('revoked_secret_token_99999'), 'Bearer token must be redacted from stderr');
          assert.ok(err.message.includes('[REDACTED]') || err.message.includes('401') || err.message.includes('Unauthorized'));
          return true;
        }
      );
    });
  } finally {
    await new Promise((r) => mockApi.server.close(r));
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
