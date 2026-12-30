import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const CORE_PY_DIR = path.join(__dirname, 'core', 'core');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      if (v.trim().startsWith('~')) throw new SandboxError('E_SANDBOX_VIOLATION', `Tilde path forbidden: ${v}`);
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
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
    mk('valuation_compute_formulas', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
      const res = spawnSync(exe, ['-B', path.join(CORE_PY_DIR, 'formula_cli.py')], {
        input: JSON.stringify({ mode: input.mode, payload: input.payload || {} }),
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: CORE_PY_DIR, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (res.status !== 0) {
        throw new Error(`valuation_compute_formulas failed: ${res.stderr || res.stdout}`);
      }
      return JSON.parse(res.stdout.trim());
    }),

    mk('valuation_run_workpapers', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const baseAbs = sandbox.resolve(input.base_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(baseAbs);
      const pyArgs = ['-B', path.join(CORE_PY_DIR, 'valuation_service.py'), '--base', baseAbs, '--json'];
      if (Array.isArray(input.projects) && input.projects.length > 0) {
        pyArgs.push('--projects', input.projects.join(','));
      }
      if (input.write) pyArgs.push('--write');
      if (input.out_path) {
        const outAbs = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
        pyArgs.push('--out', outAbs);
      }
      const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
      const res = spawnSync(exe, pyArgs, {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: CORE_PY_DIR, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      });
      let parsed = null;
      try { parsed = JSON.parse((res.stdout || '').trim()); } catch {}
      if (res.status !== 0 && !parsed) {
        throw new Error(`valuation_run_workpapers failed: ${res.stderr || res.stdout}`);
      }
      return parsed || { ok: res.status === 0, stdout: res.stdout };
    }),
  ];
}
