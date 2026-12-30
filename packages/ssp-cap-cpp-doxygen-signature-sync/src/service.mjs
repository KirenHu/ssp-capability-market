import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const PARSE_PY = path.join(PKG_ROOT, 'src', 'core', 'scripts', 'parse_function.py');
const GEN_PY = path.join(PKG_ROOT, 'src', 'core', 'scripts', 'gen_doxygen.py');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function resolvePythonBin(pythonBin = null) {
  if (typeof pythonBin === 'string' && pythonBin.trim()) return pythonBin.trim();
  if (typeof process.env.SSP_PYTHON === 'string' && process.env.SSP_PYTHON.trim()) return process.env.SSP_PYTHON.trim();
  return 'python3';
}

function runPy(pyBin, script, cliArgs) {
  const res = spawnSync(pyBin, [script, ...cliArgs], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 60000 });
  return res;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('parse_cpp_function_signatures', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const pyBin = resolvePythonBin(pythonBin);
      let targetFile = null;
      let tmpFile = null;
      if (typeof args?.file_path === 'string') {
        const abs = sandbox.resolve(args.file_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { functions: [], directory: sandbox.toRelative(abs) };
        }
        targetFile = abs;
      } else if (typeof args?.source_code === 'string') {
        tmpFile = sandbox.resolve(`.tmp_cpp_${process.pid}_${Date.now()}.hpp`, { mustExist: false, allowRoot: false });
        fs.writeFileSync(tmpFile, args.source_code, 'utf8');
        targetFile = tmpFile;
      } else {
        throw new Error('Provide file_path or source_code.');
      }

      try {
        const res = runPy(pyBin, PARSE_PY, ['--file', targetFile, '--list']);
        if (res.status !== 0) {
          throw new Error((res.stderr || res.stdout || 'parse_function.py failed').trim());
        }
        const fns = JSON.parse(res.stdout || '[]');
        return { functions: fns };
      } finally {
        if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
    }),

    mk('audit_and_generate_doxygen', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.target_path !== 'string') throw new Error('target_path is required.');
      const absTarget = sandbox.resolve(args.target_path, { mustExist: true });
      const pyBin = resolvePythonBin(pythonBin);
      const mode = args.mode || 'check';

      if (fs.statSync(absTarget).isDirectory()) {
        const res = runPy(pyBin, GEN_PY, ['--scan', absTarget]);
        if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'gen_doxygen.py scan failed').trim());
        const parsed = JSON.parse(res.stdout || '{}');
        const items = parsed.items || [];
        const uniqueFiles = new Set(items.map((i) => i.file));
        const drift = items.filter((i) => i.status !== 'ok');
        return { files_checked: uniqueFiles.size, drift_issues: drift, summary: parsed.summary || {}, diff: '' };
      }

      // Single file
      const scanRes = runPy(pyBin, '-c', [
        'import json, sys; sys.path.insert(0, sys.argv[1]); import gen_doxygen as g; print(json.dumps(g.scan_file(sys.argv[2]), ensure_ascii=False))',
        path.dirname(GEN_PY),
        absTarget,
      ]);
      if (scanRes.status !== 0) throw new Error((scanRes.stderr || 'scan_file failed').trim());
      const items = JSON.parse(scanRes.stdout || '[]');
      const drift = items.filter((i) => i.status !== 'ok');
      let diff = '';
      if ((mode === 'diff' || mode === 'apply') && items.length > 0) {
        const genArgs = ['--file', absTarget, '--name', items[0].name, '--kind', 'fun'];
        if (mode === 'apply') genArgs.push('--write');
        const gRes = runPy(pyBin, GEN_PY, genArgs);
        if (gRes.status === 0) {
          try { diff = JSON.parse(gRes.stdout || '{}').diff || ''; } catch {}
        }
      }
      return { files_checked: 1, drift_issues: drift, items, diff };
    }),
  ];
}
