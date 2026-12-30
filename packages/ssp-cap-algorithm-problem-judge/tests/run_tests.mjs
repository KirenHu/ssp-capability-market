#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-algo');
const pythonBin = opts.python || process.env.SSP_PYTHON || 'python3';
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const OJ_TOKEN = 'oj_ephemeral_secret_token_8899';

function startMockOj() {
  const state = { force401: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (state.force401 || req.headers.authorization !== `Bearer ${OJ_TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: `Unauthorized token=${OJ_TOKEN}` }));
    }
    if (u.pathname === '/api/v4/contests') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([{ id: 'c1', name: 'Spring Algorithm Round 1' }]));
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state }));
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockOj();
try {
  await runCase('e2e_loopback_status_doctor_check_problem_and_oj_sync', false, async () => {
    process.env.OJ_TOKEN = OJ_TOKEN;
    const pDir = path.join(dataDir, 'workspace', 'sum-ab');
    fs.mkdirSync(path.join(pDir, 'sample'), { recursive: true });
    fs.writeFileSync(path.join(pDir, 'spec.json'), JSON.stringify({ title: 'A + B Problem', time_limit_ms: 1000 }), 'utf8');
    fs.writeFileSync(path.join(pDir, 'sample', '1.in'), '2 3\n', 'utf8');
    fs.writeFileSync(path.join(pDir, 'sample', '1.out'), '5\n', 'utf8');

    const st = await tools.algo_problem_judge_ops.handler({ action: 'status', workspace_dir: 'workspace' }, { dataDir, sandbox, pythonBin });
    assert.equal(st.ok, true);
    assert.equal(st.data.headless_updater_disabled, true);

    const doc = await tools.algo_problem_judge_ops.handler({ action: 'doctor', workspace_dir: 'workspace' }, { dataDir, sandbox, pythonBin });
    assert.equal(doc.data.ok, true);
    assert.ok(doc.data.lines_loaded > 0);

    const chk = await tools.algo_problem_judge_ops.handler({ action: 'check_problem', workspace_dir: 'workspace', problem_id: 'sum-ab' }, { dataDir, sandbox, pythonBin });
    assert.equal(chk.ok, true);
    assert.equal(chk.data.sample_count, 1);

    const oj = await tools.algo_problem_judge_ops.handler({ action: 'judge_sync', oj_base_url: mock.baseUrl }, { dataDir, sandbox, pythonBin });
    assert.equal(oj.ok, true);
    assert.equal(oj.data.contests.length, 1);
  });

  await runCase('W2D31_T1_homedir_isolation_and_workspace_traversal', true, async () => {
    await assert.rejects(
      () => tools.algo_problem_judge_ops.handler({ action: 'status', workspace_dir: '../../etc' }, { dataDir, sandbox, pythonBin }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const oldHome = process.env.HOME;
    process.env.HOME = '/nonexistent/readonly-home';
    try {
      const doc = await tools.algo_problem_judge_ops.handler({ action: 'doctor', workspace_dir: 'workspace' }, { dataDir, sandbox, pythonBin });
      assert.equal(doc.data.ok, true);
    } finally {
      process.env.HOME = oldHome;
    }
  });

  await runCase('W2D31_T2_desktop_panel_and_updater_disabled', true, async () => {
    for (const bad of ['panel', 'desktop', 'update']) {
      await assert.rejects(
        () => tools.algo_problem_judge_ops.handler({ action: bad }, { dataDir, sandbox, pythonBin }),
        (err) => err.code === 'E_UNSUPPORTED_HEADLESS'
      );
    }
  });

  await runCase('W2D31_T3_oj_api_401_redacts_token_and_malformed_problem_spec', true, async () => {
    const badDir = path.join(dataDir, 'workspace', 'broken-prob');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'spec.json'), '{not-valid-json', 'utf8');
    const badChk = await tools.algo_problem_judge_ops.handler(
      { action: 'check_problem', workspace_dir: 'workspace', problem_id: 'broken-prob' },
      { dataDir, sandbox, pythonBin }
    );
    assert.equal(badChk.ok, false);
    assert.ok(badChk.data.errors[0].includes('Malformed spec.json'));

    mock.state.force401 = true;
    let caught = null;
    try {
      await tools.algo_problem_judge_ops.handler({ action: 'judge_sync', oj_base_url: mock.baseUrl }, { dataDir, sandbox, pythonBin });
    } catch (err) {
      caught = err;
    } finally {
      mock.state.force401 = false;
    }
    assert.ok(caught, 'Expected OJ 401 error');
    assert.equal(caught.code, 'E_OJ_UNAUTHORIZED');
    assert.ok(!caught.message.includes(OJ_TOKEN), 'OJ token must be redacted from 401 error');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-algorithm-problem-judge', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
