import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const PY_ROOT = path.join(__dirname, 'core', 'python');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder|csv)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function runBridge(payload, pythonBin) {
  const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
  const res = spawnSync(exe, ['-B', path.join(PY_ROOT, 'bridge.py')], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: PY_ROOT, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
    maxBuffer: 20 * 1024 * 1024,
  });
  let parsed = null;
  try { parsed = JSON.parse((res.stdout || '').trim()); } catch {}
  if (!parsed) {
    throw new Error(`Python bridge failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  if (!parsed.ok) {
    const err = new Error(parsed.error || 'Fee attribution failed');
    err.code = parsed.code || 'E_FEE_ERROR';
    throw err;
  }
  return parsed;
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
    mk('cn_equity_fee_calc', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (!input.code) {
        return { ok: true, empty: true, message: 'Provide code, side, price, qty to calculate fees.' };
      }
      return runBridge({ action: 'calc', ...input }, pythonBin);
    }),

    mk('cn_equity_fee_audit', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const abs = sandbox.resolve(input.settlement_csv || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(abs);
      if (fs.statSync(abs).isDirectory()) {
        return { ok: true, empty: true, rows: [], summary: { total_fills: 0 } };
      }
      let exportAbs = null;
      if (input.export_path) {
        exportAbs = sandbox.resolve(input.export_path, { mustExist: false, allowRoot: false });
      }
      const res = runBridge({
        action: 'audit',
        settlement_csv: abs,
        preset: input.preset,
        commission_rate: input.commission_rate,
        min_commission: input.min_commission,
        export_path: exportAbs,
      }, pythonBin);
      if (res.export_path) res.export_path = sandbox.toRelative(res.export_path);
      return res;
    }),

    mk('cn_equity_fee_infer_schedule', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const abs = sandbox.resolve(input.settlement_csv || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(abs);
      if (fs.statSync(abs).isDirectory()) {
        return { ok: true, empty: true, sample_count: 0, confidence: 'none' };
      }
      return runBridge({ action: 'infer', settlement_csv: abs }, pythonBin);
    }),
  ];
}
