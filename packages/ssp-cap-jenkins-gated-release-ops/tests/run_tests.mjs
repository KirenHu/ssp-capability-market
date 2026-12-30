#!/usr/bin/env node
/**
 * Offline Loopback Mock Test Suite for ssp-cap-jenkins-gated-release-ops
 * Exercises Jenkins JSON API, CSRF Crumb issuer, redirect blocking, and Zod file store (--network=none safe).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { JenkinsClient, JenkinsError, normalizeJobName, normalizeParameterName } from '../src/core/jenkins-client.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function getDataDir() {
  const idx = process.argv.indexOf('--data');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.SSP_DATA_DIR || '/tmp/jenkins-test-data';
}

function startMockJenkins() {
  const state = { crumbMode: 'ok' };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      auth: req.headers.authorization || '',
      crumb: req.headers['jenkins-crumb'] || '',
      bodyText,
    });

    // 302 redirect test endpoint (must NOT follow with Basic auth)
    if (parsed.pathname === '/job/redirect-job/api/json') {
      res.writeHead(302, { location: 'http://evil.local/steal' });
      res.end();
      return;
    }

    // 401 unauthorized echoing Authorization header
    if ((req.headers.authorization || '').includes(Buffer.from('ci:bad_jenkins_token_999').toString('base64'))) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end(`Unauthorized for ${req.headers.authorization}`);
      return;
    }

    if (parsed.pathname === '/crumbIssuer/api/json') {
      if (state.crumbMode === '404') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      if (state.crumbMode === '500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('Internal Crumb Issuer Error');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'JSESSIONID=mock-session-1; Path=/; HttpOnly',
      });
      res.end(JSON.stringify({ crumbRequestField: 'Jenkins-Crumb', crumb: 'crumb-token-abc' }));
      return;
    }

    if (parsed.pathname === '/api/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jobs: [{ name: 'deploy-prod', fullName: 'deploy-prod', url: 'http://127.0.0.1/job/deploy-prod/', color: 'blue' }],
      }));
      return;
    }

    if (parsed.pathname === '/job/deploy-prod/api/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name: 'deploy-prod',
        fullName: 'deploy-prod',
        buildable: true,
        nextBuildNumber: 43,
        lastBuild: { number: 42, url: 'http://127.0.0.1/job/deploy-prod/42/', building: false, result: 'SUCCESS' },
        property: [{ parameterDefinitions: [{ name: 'ENV' }, { name: 'VERSION' }] }],
      }));
      return;
    }

    if (parsed.pathname === '/job/deploy-prod/42/api/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        number: 42,
        url: 'http://127.0.0.1/job/deploy-prod/42/',
        building: false,
        result: 'SUCCESS',
        timestamp: 1730000000000,
        duration: 12000,
        displayName: '#42',
      }));
      return;
    }

    if (parsed.pathname === '/job/deploy-prod/42/logText/progressiveText') {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'x-text-size': '34',
        'x-more-data': 'false',
      });
      res.end('Started by user ci\nFinished: SUCCESS\n');
      return;
    }

    if (parsed.pathname === '/job/deploy-prod/buildWithParameters' && req.method === 'POST') {
      res.writeHead(201, { location: 'http://127.0.0.1/queue/item/777/' });
      res.end();
      return;
    }

    if (parsed.pathname === '/job/deploy-prod/42/stop' && req.method === 'POST') {
      res.writeHead(302, { location: 'http://127.0.0.1/job/deploy-prod/42/' });
      res.end();
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state, requests });
    });
  });
}

async function runTests() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = await startMockJenkins();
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
    await testCase('E2E_jenkins_jobs_logs_crumb_trigger_and_zod_store', async () => {
      const envJk = {
        ...process.env,
        JENKINS_BASE_URL: mock.baseUrl,
        JENKINS_USERNAME: 'ci',
        JENKINS_API_TOKEN: 'good_jenkins_tok_12345',
      };

      const jobs = JSON.parse(
        (await execFileAsync('node', [CLI_PATH, '--tool', 'jenkins_job_and_build_inspect', '--data', dataDir, '--input', '{"action":"list_jobs"}'], {
          encoding: 'utf8',
          env: envJk,
        })).stdout
      );
      assert.equal(jobs.ok, true);
      assert.equal(jobs.data.jobs[0].name, 'deploy-prod');

      const logOut = JSON.parse(
        (await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'jenkins_job_and_build_inspect', '--data', dataDir, '--input', '{"action":"console_log","job_name":"deploy-prod","build_number":42}'],
          { encoding: 'utf8', env: envJk }
        )).stdout
      );
      assert.equal(logOut.ok, true);
      assert.ok(logOut.data.text.includes('Finished: SUCCESS'));

      const trig = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'jenkins_gated_build_trigger',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({
              action: 'trigger_build',
              job_name: 'deploy-prod',
              parameters: { ENV: 'staging', VERSION: '1.2.3' },
              approved: true,
            }),
          ],
          { encoding: 'utf8', env: envJk }
        )).stdout
      );
      assert.equal(trig.ok, true);
      assert.equal(trig.crumb_used, true);
      assert.equal(trig.result.queueId, 777);

      const act = JSON.parse(
        (await execFileAsync('node', [CLI_PATH, '--tool', 'jenkins_job_and_build_inspect', '--data', dataDir, '--input', '{"action":"list_activity"}'], {
          encoding: 'utf8',
          env: envJk,
        })).stdout
      );
      assert.equal(act.ok, true);
      assert.ok(act.data.tracked_jobs.includes('deploy-prod'));
      assert.ok(fs.existsSync(path.join(dataDir, 'jenkins-activity.json')));
    });

    // W2B05_T1: refuse 302 redirect & redact token on 401
    await testCase('W2B05_T1_redirect_auth_strip_and_401', async () => {
      const client = new JenkinsClient({ baseUrl: mock.baseUrl, username: 'ci', apiToken: 'good_jenkins_tok_12345' });
      await assert.rejects(
        () => client.getJob('redirect-job'),
        (err) => err instanceof JenkinsError && err.code === 'JENKINS_REDIRECT'
      );

      const badTok = 'bad_jenkins_token_999';
      const badClient = new JenkinsClient({ baseUrl: mock.baseUrl, username: 'ci', apiToken: badTok });
      await assert.rejects(
        () => badClient.listJobs(),
        (err) => {
          assert.ok(err instanceof JenkinsError);
          assert.equal(err.httpStatus, 401);
          assert.ok(!err.message.includes(badTok), '401 error must not leak API token');
          assert.ok(!JSON.stringify(err.details || {}).includes(badTok), '401 details must not leak API token');
          return true;
        }
      );
    });

    // W2B05_T2: crumbIssuer 404 degrades cleanly while 500 fails explicitly
    await testCase('W2B05_T2_csrf_crumb_404_fallback_vs_403', async () => {
      const client = new JenkinsClient({ baseUrl: mock.baseUrl, username: 'ci', apiToken: 'good_jenkins_tok_12345' });
      mock.state.crumbMode = '404';
      const okRes = await client.triggerBuild('deploy-prod', { ENV: 'qa' });
      assert.equal(okRes.status, 'QUEUED');
      assert.equal(client.lastCrumbUsed, false);

      mock.state.crumbMode = '500';
      await assert.rejects(
        () => client.triggerBuild('deploy-prod', { ENV: 'qa' }),
        (err) => err instanceof JenkinsError && err.httpStatus === 500
      );
      mock.state.crumbMode = 'ok';
    });

    // W2B05_T3: unapproved trigger blocked locally without contacting Jenkins
    await testCase('W2B05_T3_unapproved_trigger_blocked', async () => {
      const before = mock.requests.length;
      let blocked = false;
      try {
        await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'jenkins_gated_build_trigger',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({ action: 'trigger_build', job_name: 'deploy-prod', approved: false }),
          ],
          { encoding: 'utf8', env: { ...process.env, JENKINS_BASE_URL: mock.baseUrl, JENKINS_USERNAME: 'ci', JENKINS_API_TOKEN: 'good' } }
        );
      } catch (err) {
        blocked = String(err.stderr || '').includes('E_APPROVAL_REQUIRED');
      }
      assert.equal(blocked, true);
      assert.equal(mock.requests.length, before, 'Mock Jenkins must not be contacted when approved=false');
    });

    // W2B05_T4: job_name traversal & control-char parameter injection rejected
    await testCase('W2B05_T4_job_name_and_param_injection', async () => {
      assert.throws(
        () => normalizeJobName('../../scriptText'),
        (err) => err instanceof JenkinsError && err.code === 'JENKINS_INVALID_JOB'
      );
      assert.throws(
        () => normalizeParameterName('ENV\nINJECT=1'),
        (err) => err instanceof JenkinsError && err.code === 'JENKINS_INVALID_PARAMETER'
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
