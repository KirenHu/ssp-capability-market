/**
 * SSP Service Adapter for ssp-cap-flaky-test-statistical-detector
 */
import { spawn as cpSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { resolveConfig } from './core/config.js';
import { parseJsonReport, parseJunitReport, parseTapReport } from './core/parse.js';
import { createSubprocessRunner } from './core/runner.js';
import { createStore } from './core/store.js';
import { buildFlakeTools } from './core/tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function makeBoundedCollector(maxBytes) {
  const chunks = [];
  let total = 0;
  let lossy = false;
  return {
    push(buf) {
      if (total >= maxBytes) { lossy = true; return; }
      const rem = maxBytes - total;
      if (buf.length > rem) {
        chunks.push(buf.subarray(0, rem));
        total += rem;
        lossy = true;
      } else {
        chunks.push(buf);
        total += buf.length;
      }
    },
    readFrom() {
      return { text: Buffer.concat(chunks, total).toString('utf8'), lossy };
    },
  };
}

function nodeSpawnAdapter({ argv, cwd, stdio, graceMs = 5000, signal }) {
  const outMax = stdio?.stdout?.maxBytes ?? 4 * 1024 * 1024;
  const errMax = stdio?.stderr?.maxBytes ?? 4 * 1024 * 1024;
  const outCol = makeBoundedCollector(outMax);
  const errCol = makeBoundedCollector(errMax);

  const child = cpSpawn(argv[0], argv.slice(1), {
    cwd,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });

  child.stdout?.on('data', (d) => outCol.push(d));
  child.stderr?.on('data', (d) => errCol.push(d));

  let killTimer = null;
  const onAbort = () => {
    try { child.kill('SIGTERM'); } catch {}
    killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, Math.min(graceMs, 3000));
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const done = new Promise((resolve, reject) => {
    child.on('error', (err) => {
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code, sig) => {
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, signal: sig });
    });
  });

  return { done, collected: { stdout: outCol, stderr: errCol } };
}

function makeScopedRuntime(dataDir, repoAbs) {
  const storeDir = path.join(dataDir, '.flakefinder');
  const tmpDir = path.join(storeDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.SSP_DATA_DIR = dataDir;
  process.env.SSP_FLAKE_TMP_DIR = tmpDir;
  const cfg = resolveConfig({
    dataDir: storeDir,
    quarantineFile: path.join(storeDir, 'quarantine.json'),
    writeApproval: false,
  }, repoAbs);
  const runner = createSubprocessRunner(nodeSpawnAdapter, cfg.graceMs, cfg.timeoutMs);
  const store = createStore(cfg.dataDir, cfg.quarantineFile);
  const upstreamTools = new Map(buildFlakeTools(cfg, runner, store).map((t) => [t.name, t]));
  return { cfg, runner, store, upstreamTools };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('flaky_detect', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const repoRel = typeof args?.repo_dir === 'string' && args.repo_dir.trim() ? args.repo_dir : '.';
      const repoAbs = sandbox.resolve(repoRel, { mustExist: true, allowRoot: true });
      if (!args?.target) {
        return { ok: true, mode: 'directory_probe', repo_dir: sandbox.toRelative(repoAbs) };
      }
      const target = String(args.target).trim();
      if (!target || target.startsWith('-')) {
        throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid or flag-injection test target rejected: ${target}`);
      }
      // Verify target stays strictly inside --data sandbox
      const targetAbs = sandbox.resolve(path.resolve(repoAbs, target), { mustExist: false, allowRoot: false });
      const targetRelToRepo = path.relative(repoAbs, targetAbs);
      if (targetRelToRepo.startsWith('..') || path.isAbsolute(targetRelToRepo)) {
        throw new SandboxError('E_SANDBOX_VIOLATION', `Test target escapes repo_dir sandbox: ${target}`);
      }

      const { upstreamTools } = makeScopedRuntime(dataDir, repoAbs);
      const tool = upstreamTools.get('flaky_detect');
      const res = await tool.execute({
        target: targetRelToRepo,
        framework: args.framework,
        runs: args.runs,
        concurrency: args.concurrency,
        mode: args.mode,
        testName: args.test_name,
        shuffle: args.shuffle,
        seed: args.seed,
      }, { agent: { session: { header: { cwd: repoAbs } } } });
      return res;
    }),

    mkTool('flaky_parse_report', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.report_path !== 'string') {
        throw new Error('Missing required string parameter: report_path');
      }
      const absReport = sandbox.resolve(args.report_path, { mustExist: true, allowRoot: false });
      const raw = fs.readFileSync(absReport, 'utf8');
      const fmt = String(args.format || '').toLowerCase();
      let parsed;
      try {
        if (fmt === 'junit' || fmt === 'xml') parsed = parseJunitReport(raw);
        else if (fmt === 'tap') parsed = parseTapReport(raw);
        else if (fmt === 'json' || fmt === 'vitest' || fmt === 'jest') parsed = parseJsonReport(raw, fmt === 'jest' ? 'jest' : 'vitest');
        else throw new Error(`Unsupported report format: ${args.format}`);
      } catch (err) {
        return {
          report_path: sandbox.toRelative(absReport),
          format: fmt,
          case_count: 0,
          anomaly: true,
          parse_error: err?.message || String(err),
        };
      }
      const tests = Array.isArray(parsed?.tests) ? parsed.tests : [];
      const hasBailOut = tests.some((t) => /bails*out/i.test(t?.name || '') || t?.error?.type === 'BailOutError');
      const anomaly = !parsed?.success || tests.length === 0 || hasBailOut || /Bail out!/i.test(raw) || (fmt === 'junit' && !/<\/testsuite>/i.test(raw));
      return {
        report_path: sandbox.toRelative(absReport),
        format: fmt,
        case_count: tests.length,
        anomaly,
        parsed,
      };
    }),

    mkTool('flaky_quarantine_ledger', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const action = String(args?.action || 'report').toLowerCase();
      const { upstreamTools } = makeScopedRuntime(dataDir, dataDir);
      const execCtx = { agent: { session: { header: { cwd: dataDir } } } };
      if (action === 'quarantine') {
        return await upstreamTools.get('flaky_quarantine').execute({
          tests: Array.isArray(args.tests) ? args.tests : [args.test_ref],
          reason: args.reason || 'quarantined',
        }, execCtx);
      }
      if (action === 'clear') {
        return await upstreamTools.get('flaky_clear').execute({
          tests: Array.isArray(args.tests) ? args.tests : [args.test_ref],
        }, execCtx);
      }
      if (action === 'history') {
        return await upstreamTools.get('flaky_history').execute({
          limit: args.limit ?? 20,
        }, execCtx);
      }
      return await upstreamTools.get('flaky_report').execute({
        historyLimit: args.limit ?? 20,
      }, execCtx);
    }),
  ];
}
