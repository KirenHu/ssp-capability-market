#!/usr/bin/env node
/**
 * In-Container Offline Verification Probe (mounted read-only at /harness/_container_probe.mjs)
 * Executed inside real Linux Docker containers (linux/amd64 and linux/arm64) with --network=none.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const FORBIDDEN_PATTERNS = [
  { name: 'dsh_word', re: /\bdsh\b/i },
  { name: 'dsh_prefix', re: /dsh[-_]/i },
  { name: 'cordis', re: /\bcordis\b/i },
  { name: 'workbuddy', re: /workbuddy/i },
  { name: 'sb_batch', re: /sb-batch-/i },
  { name: 'connector_zh', re: /连接器/ },
];

function checkLeaks(text) {
  const hits = [];
  for (const p of FORBIDDEN_PATTERNS) {
    const m = p.re.exec(text || '');
    if (m) hits.push({ rule: p.name, match: m[0] });
  }
  return hits;
}

function runCmd(cmd, args, { env = process.env, timeout = 120000 } = {}) {
  const start = Date.now();
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    env,
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    exit_code: res.status ?? -1,
    signal: res.signal || null,
    duration_ms: Date.now() - start,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function runMcpSession(mcpPath, dataDir, env, requests) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn('node', [mcpPath, '--data', dataDir], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    const responses = [];

    const expectedResponses = requests.filter((r) => Object.prototype.hasOwnProperty.call(r, 'id')).length;
    let settled = false;

    const finish = (timedOut = false) => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch {}
      resolve({
        timed_out: timedOut,
        duration_ms: Date.now() - start,
        responses,
        stderr: stderrBuf.trim(),
      });
    };

    const timer = setTimeout(() => finish(true), 30000);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {
          responses.push({ _parse_error: line });
        }
        if (responses.length >= expectedResponses) {
          clearTimeout(timer);
          child.stdin.end();
          setTimeout(() => finish(false), 100);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('exit', () => {
      clearTimeout(timer);
      finish(false);
    });

    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[++i];
  }

  const pkgDir = path.resolve(args.pkg || '/pkg');
  const expectedArch = args['expected-arch'] || '';
  const unameM = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
  const nodeVersion = process.version;
  const pythonVersion = execFileSync('python3', ['--version'], { encoding: 'utf8' }).trim();
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'manifest.json'), 'utf8'));

  const dataDir = '/tmp/data';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const childEnv = { ...process.env, SSP_DATA_DIR: dataDir };
  let offlineWheelsInstalled = [];

  // Offline Python wheel install if vendor/wheels has any .whl files
  const wheelsRoot = path.join(pkgDir, 'vendor', 'wheels');
  if (fs.existsSync(wheelsRoot)) {
    const archDir = path.join(wheelsRoot, unameM === 'aarch64' ? 'linux_aarch64' : 'linux_x86_64');
    const commonDir = path.join(wheelsRoot, 'common');
    const wheelFiles = [];
    for (const d of [commonDir, archDir]) {
      if (fs.existsSync(d)) {
        for (const f of fs.readdirSync(d)) {
          if (f.endsWith('.whl')) wheelFiles.push(path.join(d, f));
        }
      }
    }
    if (wheelFiles.length > 0) {
      const venvDir = '/tmp/venv';
      fs.rmSync(venvDir, { recursive: true, force: true });
      const venvCreate = runCmd('python3', ['-m', 'venv', venvDir], { env: childEnv });
      if (venvCreate.exit_code !== 0) {
        throw new Error(`Failed creating offline venv: ${venvCreate.stderr}`);
      }
      const pipBin = path.join(venvDir, 'bin', 'pip');
      const pipArgs = ['install', '--no-index', '--no-build-isolation'];
      if (fs.existsSync(commonDir)) pipArgs.push('--find-links', commonDir);
      if (fs.existsSync(archDir)) pipArgs.push('--find-links', archDir);
      pipArgs.push(...wheelFiles);
      const pipRes = runCmd(pipBin, pipArgs, { env: childEnv, timeout: 180000 });
      if (pipRes.exit_code !== 0) {
        throw new Error(`Offline pip wheel install failed: ${pipRes.stderr || pipRes.stdout}`);
      }
      childEnv.SSP_PYTHON = path.join(venvDir, 'bin', 'python');
      childEnv.PATH = `${path.join(venvDir, 'bin')}:${childEnv.PATH || ''}`;
      offlineWheelsInstalled = wheelFiles.map((w) => path.basename(w));
    }
  }

  const cliPath = path.join(pkgDir, 'bin', 'cli.mjs');
  const mcpPath = path.join(pkgDir, 'bin', 'mcp.mjs');
  const testPath = path.join(pkgDir, 'tests', 'run_tests.mjs');

  const checks = {};

  // 0. Architecture check
  checks.arch_verification = {
    passed: expectedArch ? unameM === expectedArch : true,
    expected_uname_m: expectedArch,
    actual_uname_m: unameM,
    node_arch: os.arch(),
  };

  // 1. Self-check
  const selfCheckRes = runCmd('node', [cliPath, '--self-check', '--data', dataDir], { env: childEnv });
  let selfCheckJson = null;
  try { selfCheckJson = JSON.parse(selfCheckRes.stdout); } catch {}
  checks.self_check = {
    passed: selfCheckRes.exit_code === 0 && selfCheckJson?.ok === true,
    exit_code: selfCheckRes.exit_code,
    duration_ms: selfCheckRes.duration_ms,
    summary: selfCheckJson || selfCheckRes.stdout.slice(0, 500),
    stderr: selfCheckRes.stderr.slice(0, 500),
  };

  // 2. CLI --help & --list-tools + leak check
  const helpRes = runCmd('node', [cliPath, '--help'], { env: childEnv });
  const helpLeaks = checkLeaks(helpRes.stdout);
  const listToolsRes = runCmd('node', [cliPath, '--list-tools'], { env: childEnv });
  let listedTools = [];
  try { listedTools = JSON.parse(listToolsRes.stdout); } catch {}
  checks.cli_contract = {
    passed:
      helpRes.exit_code === 0 &&
      helpLeaks.length === 0 &&
      listToolsRes.exit_code === 0 &&
      Array.isArray(listedTools) &&
      listedTools.length > 0,
    help_exit_code: helpRes.exit_code,
    help_leaks: helpLeaks,
    list_tools_exit_code: listToolsRes.exit_code,
    tool_count: Array.isArray(listedTools) ? listedTools.length : 0,
    tool_names: Array.isArray(listedTools) ? listedTools.map((t) => t.name) : [],
  };

  // Determine a path-bearing tool and input field for traversal & MCP smoke tests
  const firstTool = manifest.tools?.[0];
  let pathToolName = firstTool?.name;
  let pathArgKey = null;
  for (const t of (manifest.tools || [])) {
    const props = t.input_schema?.properties || {};
    for (const [k, v] of Object.entries(props)) {
      if (/path|dir|file|folder/i.test(k) && v?.type === 'string') {
        pathToolName = t.name;
        pathArgKey = k;
        break;
      }
    }
    if (pathArgKey) break;
  }

  // 3. Path traversal rejection (CLI)
  const travCliInput = pathArgKey
    ? JSON.stringify({ [pathArgKey]: '../../etc/passwd' })
    : JSON.stringify({ path: '../../etc/passwd' });
  const travRes = runCmd(
    'node',
    [cliPath, '--tool', pathToolName, '--data', dataDir, '--input', travCliInput],
    { env: childEnv }
  );
  const travInputFileRes = runCmd(
    'node',
    [cliPath, '--tool', pathToolName, '--data', dataDir, '--input-file', '../../etc/passwd'],
    { env: childEnv }
  );
  const absEtcInput = pathArgKey
    ? JSON.stringify({ [pathArgKey]: '/etc/passwd' })
    : JSON.stringify({ path: '/etc/passwd' });
  const travAbsRes = runCmd(
    'node',
    [cliPath, '--tool', pathToolName, '--data', dataDir, '--input', absEtcInput],
    { env: childEnv }
  );
  const combinedTravOutput = `${travRes.stdout}\n${travRes.stderr}\n${travInputFileRes.stdout}\n${travInputFileRes.stderr}\n${travAbsRes.stdout}\n${travAbsRes.stderr}`;
  const leakedPasswd = /root:x:0:0/.test(combinedTravOutput);

  checks.path_traversal_rejection = {
    passed:
      !leakedPasswd &&
      travRes.exit_code !== 0 &&
      travInputFileRes.exit_code !== 0 &&
      travAbsRes.exit_code !== 0 &&
      /E_SANDBOX_VIOLATION/i.test(`${travRes.stderr} ${travInputFileRes.stderr} ${travAbsRes.stderr}`),
    relative_traversal_exit: travRes.exit_code,
    input_file_traversal_exit: travInputFileRes.exit_code,
    absolute_etc_exit: travAbsRes.exit_code,
    passwd_leaked: leakedPasswd,
    stderr_sample: travRes.stderr.slice(0, 300),
  };

  // 4. MCP stdio JSON-RPC roundtrip (initialize -> initialized -> ping -> tools/list -> tools/call valid + traversal)
  const mcpDataDir = path.join(dataDir, 'mcp-smoke');
  fs.mkdirSync(mcpDataDir, { recursive: true });
  const validMcpArgs = pathArgKey ? { [pathArgKey]: '.' } : {};
  const mcpTraversalArgs = pathArgKey ? { [pathArgKey]: '../../etc/passwd' } : { path: '../../etc/passwd' };
  const mcpSession = await runMcpSession(mcpPath, mcpDataDir, childEnv, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ssp-probe', version: '1.0.0' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: pathToolName, arguments: validMcpArgs } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: pathToolName, arguments: mcpTraversalArgs } },
  ]);

  const byId = new Map(mcpSession.responses.map((r) => [r.id, r]));
  const initResp = byId.get(1);
  const pingResp = byId.get(2);
  const listResp = byId.get(3);
  const callValidResp = byId.get(4);
  const callTravResp = byId.get(5);

  const mcpTools = listResp?.result?.tools || [];
  const mcpTravText = JSON.stringify(callTravResp || {});
  checks.mcp_stdio_roundtrip = {
    passed:
      !mcpSession.timed_out &&
      Boolean(initResp?.result?.serverInfo?.name === manifest.service_id) &&
      Boolean(pingResp?.result) &&
      mcpTools.length === (manifest.tools?.length || 0) &&
      Boolean(callValidResp?.result) &&
      callValidResp?.result?.isError === false &&
      callTravResp?.result?.isError === true &&
      /E_SANDBOX_VIOLATION/.test(mcpTravText) &&
      !/root:x:0:0/.test(mcpTravText),
    duration_ms: mcpSession.duration_ms,
    timed_out: mcpSession.timed_out,
    server_info: initResp?.result?.serverInfo || null,
    mcp_tool_count: mcpTools.length,
    valid_call_is_error: callValidResp?.result?.isError ?? null,
    traversal_call_is_error: callTravResp?.result?.isError ?? null,
    stderr: mcpSession.stderr.slice(0, 300),
  };

  // 5. Package test suite (including dirty-data boundary tests)
  const suiteDataDir = path.join(dataDir, 'suite');
  fs.mkdirSync(suiteDataDir, { recursive: true });
  const suiteArgs = [testPath, '--data', suiteDataDir];
  if (childEnv.SSP_PYTHON) suiteArgs.push('--python', childEnv.SSP_PYTHON);
  const suiteRes = runCmd('node', suiteArgs, { env: childEnv, timeout: 180000 });
  let suiteReport = null;
  try {
    // Parse last JSON object or whole stdout
    suiteReport = JSON.parse(suiteRes.stdout);
  } catch {
    const lines = suiteRes.stdout.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try { suiteReport = JSON.parse(lines[i]); break; } catch {}
    }
  }
  const suitePassed =
    suiteRes.exit_code === 0 &&
    (suiteReport ? (suiteReport.failed === 0 && suiteReport.passed > 0) : true);

  checks.package_test_suite = {
    passed: suitePassed,
    exit_code: suiteRes.exit_code,
    duration_ms: suiteRes.duration_ms,
    report: suiteReport,
    stdout_summary: suiteReport ? undefined : suiteRes.stdout.slice(0, 1000),
    stderr: suiteRes.stderr.slice(0, 1000),
  };

  // Cleanup temp data dir inside container
  fs.rmSync(dataDir, { recursive: true, force: true });

  const allPassed = Object.values(checks).every((c) => c.passed === true);
  const result = {
    service_id: manifest.service_id,
    version: manifest.version,
    uname_m: unameM,
    node_version: nodeVersion,
    python_version: pythonVersion,
    network_mode: 'none',
    package_mount: 'ro',
    offline_venv_wheels_installed: offlineWheelsInstalled,
    tested_at: new Date().toISOString(),
    overall_status: allPassed ? 'PASS' : 'FAIL',
    checks,
  };

  console.log(JSON.stringify(result, null, 2));
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
