/**
 * SSP Service Adapter for ssp-cap-exact-symbolic-finmath
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const WORKER_PY = path.join(PKG_ROOT, 'src', 'core', 'worker.py');
const PACKS_DIR = path.join(PKG_ROOT, 'src', 'core', 'packs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolvePython(pythonBin) {
  if (pythonBin) return pythonBin;
  if (process.env.SSP_PYTHON) return process.env.SSP_PYTHON;
  if (fs.existsSync('/tmp/venv/bin/python')) return '/tmp/venv/bin/python';
  return 'python3';
}

function runWorkerRequest(reqObj, dataDir, pythonBin) {
  const py = resolvePython(pythonBin);
  const res = spawnSync(py, [WORKER_PY], {
    input: JSON.stringify(reqObj) + '\n',
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: dataDir,
      CALC_HOME: dataDir,
      SSP_DATA_DIR: dataDir,
      SSP_CALC_BUILTIN_PACKS: PACKS_DIR,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  });
  if (res.error) {
    throw new Error(`Python math worker spawn error: ${res.error.message}`);
  }
  const lines = (res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let response = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed.id === reqObj.id) {
        response = parsed;
        break;
      }
    } catch {}
  }
  if (!response) {
    throw new Error(`Python math worker returned no result (exit=${res.status}): ${(res.stderr || res.stdout || '').slice(0, 500)}`);
  }
  return response;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('query_calc_history', async (args, { sandbox }) => {
      const rel = args?.history_path || 'history.jsonl';
      const resolved = sandbox.resolve(rel, { mustExist: false, allowRoot: true });
      const target = resolved === sandbox.root ? sandbox.resolve('history.jsonl', { mustExist: false, allowRoot: false }) : resolved;
      const limit = Math.min(200, Math.max(1, Number(args?.limit ?? 20)));
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return { entries: [] };
      }
      const lines = fs.readFileSync(target, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
      const entries = lines.slice(-limit).map((l) => {
        try { return JSON.parse(l); } catch { return { raw: l }; }
      });
      return { entries };
    }),

    mk('evaluate_exact_math', async (args, { dataDir, pythonBin }) => {
      const expr = args?.expr ?? '';
      const steps = Array.isArray(args?.steps) ? args.steps : [];
      if (!expr && steps.length === 0) {
        throw new Error('Either expr or steps is required.');
      }
      const out = runWorkerRequest(
        {
          id: 1,
          expr,
          steps,
          defs: args?.defs,
          record_history: args?.record_history !== false,
        },
        dataDir,
        pythonBin
      );
      if (out.e) {
        return {
          ok: false,
          value: null,
          exact: null,
          decimal: null,
          error_type: out.e,
          error: out.msg || out.e,
        };
      }
      const valStr = Array.isArray(out.v) ? out.v.join(', ') : String(out.v ?? '');
      return {
        ok: true,
        value: valStr,
        exact: out.exact !== undefined ? String(out.exact) : valStr,
        decimal: out.decimal !== undefined ? String(out.decimal) : valStr,
        step_results: out.steps || [],
      };
    }),
  ];
}
