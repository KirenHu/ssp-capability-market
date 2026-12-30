#!/usr/bin/env node
/**
 * Offline Loopback Mock Test Suite for ssp-cap-github-release-workflow-ops
 * Exercises GitHub REST v3 endpoints via 127.0.0.1 mock HTTP server (--network=none safe).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createGitHubClient, GitHubError } from '../src/core/github.js';
import { tokenFingerprint } from '../src/core/auth.js';
import { encryptSecretValue } from '../src/core/tools/repo-settings.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function getDataDir() {
  const idx = process.argv.indexOf('--data');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.SSP_DATA_DIR || '/tmp/github-test-data';
}

function startMockGitHub() {
  const hits = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const key = `${req.method} ${parsed.pathname}`;
    const count = (hits.get(key) || 0) + 1;
    hits.set(key, count);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, pathname: parsed.pathname, auth: req.headers.authorization || '', bodyText });

    const baseHeaders = {
      'content-type': 'application/json',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
      'x-oauth-scopes': 'repo, workflow',
    };

    // 401 unauthorized echoing PAT
    if ((req.headers.authorization || '').includes('ghp_secret1234567890abcdef')) {
      res.writeHead(401, baseHeaders);
      res.end(JSON.stringify({ message: 'Bad credentials for ghp_secret1234567890abcdef' }));
      return;
    }

    // Retry behavior endpoints:
    // GET /repos/retry-org/retry-repo/pulls -> 502 once then 200
    if (req.method === 'GET' && parsed.pathname === '/repos/retry-org/retry-repo/pulls') {
      if (count === 1) {
        res.writeHead(502, baseHeaders);
        res.end(JSON.stringify({ message: 'Bad Gateway transient' }));
        return;
      }
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify([{ number: 7, title: 'Recovered PR', state: 'open', user: { login: 'dev' } }]));
      return;
    }

    // POST /repos/retry-org/retry-repo/issues -> always 502 (must NOT retry)
    if (req.method === 'POST' && parsed.pathname === '/repos/retry-org/retry-repo/issues') {
      res.writeHead(502, baseHeaders);
      res.end(JSON.stringify({ message: 'Upstream write timeout' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/user') {
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify({ login: 'ssp-bot', id: 1001 }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/repos/acme/app/pulls') {
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify([{ number: 12, title: 'feat: add telemetry', state: 'open', user: { login: 'alice' }, head: { ref: 'feat/tel' }, base: { ref: 'main' } }]));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/repos/acme/app/issues') {
      const payload = JSON.parse(bodyText || '{}');
      res.writeHead(201, baseHeaders);
      res.end(JSON.stringify({ number: 55, title: payload.title, state: 'open', html_url: 'http://127.0.0.1/acme/app/issues/55' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/repos/acme/app/actions/runs') {
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify({ total_count: 1, workflow_runs: [{ id: 9001, name: 'CI', status: 'completed', conclusion: 'success' }] }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/repos/acme/app/releases') {
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify([{ id: 301, tag_name: 'v1.2.0', name: 'Release 1.2.0', draft: false }]));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/repos/acme/app/actions/variables') {
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify({ total_count: 1, variables: [{ name: 'DEPLOY_ENV', value: 'staging' }] }));
      return;
    }

    res.writeHead(404, baseHeaders);
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, hits, requests });
    });
  });
}

async function runTests() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = await startMockGitHub();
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
    await testCase('E2E_github_pulls_issues_actions_releases_audit', async () => {
      const pat = 'ghp_validtesttoken_000111222333';
      const envGh = { ...process.env, GITHUB_API_BASE_URL: mock.baseUrl, GITHUB_TOKEN: pat };

      const pullsOut = JSON.parse(
        (await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'github_pr_and_issue_ops', '--data', dataDir, '--input', '{"owner":"acme","repo":"app","action":"list_pulls"}'],
          { encoding: 'utf8', env: envGh }
        )).stdout
      );
      assert.equal(pullsOut.ok, true);

      const issueOut = JSON.parse(
        (await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'github_pr_and_issue_ops', '--data', dataDir, '--input', '{"owner":"acme","repo":"app","action":"create_issue","title":"Release checklist"}'],
          { encoding: 'utf8', env: envGh }
        )).stdout
      );
      assert.equal(issueOut.ok, true);
      assert.equal(issueOut.data.number, 55);

      const runsOut = JSON.parse(
        (await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'github_release_and_actions_ops', '--data', dataDir, '--input', '{"owner":"acme","repo":"app","action":"list_workflow_runs"}'],
          { encoding: 'utf8', env: envGh }
        )).stdout
      );
      assert.equal(runsOut.ok, true);

      const varsOut = JSON.parse(
        (await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'github_release_and_actions_ops', '--data', dataDir, '--input', '{"owner":"acme","repo":"app","action":"list_variables"}'],
          { encoding: 'utf8', env: envGh }
        )).stdout
      );
      assert.equal(varsOut.ok, true);

      const auditFile = path.join(dataDir, 'github-ops-audit.jsonl');
      assert.ok(fs.existsSync(auditFile), 'Audit log must be created inside --data');
      const auditText = fs.readFileSync(auditFile, 'utf8');
      assert.ok(!auditText.includes(pat), 'Raw GITHUB_TOKEN must NEVER be persisted in audit log');
      assert.ok(auditText.includes(tokenFingerprint(pat)), 'Audit log must store SHA-256 fingerprint');
    });

    // W2B02_T1: POST never auto-retried on 502 while GET retries safely
    await testCase('W2B02_T1_write_never_retried_on_502', async () => {
      const client = createGitHubClient({
        token: 'ghp_validtesttoken_000111222333',
        baseUrl: mock.baseUrl,
        maxRetries: 2,
        retryBaseMs: 10,
        maxRetryDelayMs: 50,
      });

      const getRes = await client.get('/repos/retry-org/retry-repo/pulls');
      assert.equal(getRes.status, 200);
      assert.equal(getRes.attempts, 2);
      assert.equal(mock.hits.get('GET /repos/retry-org/retry-repo/pulls'), 2);

      await assert.rejects(
        () => client.post('/repos/retry-org/retry-repo/issues', { title: 'Once only' }),
        (err) => err instanceof GitHubError && err.status === 502 && err.attempts === 1
      );
      assert.equal(mock.hits.get('POST /repos/retry-org/retry-repo/issues'), 1, 'POST must execute exactly 1 attempt');
    });

    // W2B02_T2: 401/403 & tokenFingerprint never leak raw PAT
    await testCase('W2B02_T2_401_403_token_fingerprint_no_leak', async () => {
      const secretPat = 'ghp_secret1234567890abcdef';
      const fp = tokenFingerprint(secretPat);
      assert.equal(fp.length, 16);
      assert.ok(!fp.includes('secret'));

      const client = createGitHubClient({ token: secretPat, baseUrl: mock.baseUrl });
      await assert.rejects(
        () => client.get('/user'),
        (err) => {
          assert.ok(err instanceof GitHubError);
          assert.equal(err.status, 401);
          assert.ok(!err.message.includes(secretPat), 'GitHubError message must redact raw PAT');
          assert.ok(!JSON.stringify(err.details || {}).includes(secretPat), 'GitHubError details must redact raw PAT');
          return true;
        }
      );
    });

    // W2B02_T3: encryptSecretValue throws clean typed error without tweetnacl crash
    await testCase('W2B02_T3_missing_sealed_box_crypto_clean_error', async () => {
      await assert.rejects(
        () => encryptSecretValue('my-secret-val', Buffer.alloc(32, 7).toString('base64')),
        (err) => err.code === 'E_UNSUPPORTED_SEALED_BOX_CRYPTO'
      );
    });

    // W2B02_T4: traversal owner/repo rejected before any outbound HTTP call
    await testCase('W2B02_T4_invalid_owner_repo_and_traversal', async () => {
      const before = mock.requests.length;
      let rejected = false;
      try {
        await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'github_pr_and_issue_ops', '--data', dataDir, '--input', '{"owner":"../..","repo":"etc/passwd","action":"list_pulls"}'],
          { encoding: 'utf8', env: { ...process.env, GITHUB_API_BASE_URL: mock.baseUrl, GITHUB_TOKEN: 'ghp_valid' } }
        );
      } catch (err) {
        rejected = String(err.stderr || '').includes('E_INVALID_INPUT');
      }
      assert.equal(rejected, true);
      assert.equal(mock.requests.length, before, 'Zero HTTP calls should hit mock server on invalid owner/repo');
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
