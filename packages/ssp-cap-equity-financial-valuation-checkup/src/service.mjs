import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const FIN_SCRIPT = path.join(__dirname, 'core', 'assets', 'financial', 'scripts', 'checkup.py');
const VAL_SCRIPT = path.join(__dirname, 'core', 'assets', 'valuation', 'scripts', 'checkup.py');
const CONTRACT_SCRIPT = path.join(__dirname, 'core', 'assets', 'valuation', 'scripts', 'to_contract.py');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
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
    mk('equity_financial_checkup', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const dataAbs = sandbox.resolve(input.data_path || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(dataAbs);
      if (fs.statSync(dataAbs).isDirectory()) {
        return { ok: true, empty: true, message: 'Directory contains no financial checkup JSON.' };
      }
      const outDir = sandbox.resolve(input.out_dir || 'reports', { mustExist: false, allowRoot: false });
      fs.mkdirSync(outDir, { recursive: true });
      const pyArgs = ['-B', FIN_SCRIPT, '--data', dataAbs, '--out', outDir];
      if (input.peers_path) {
        const peersAbs = sandbox.resolve(input.peers_path, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(peersAbs);
        pyArgs.push('--peers', peersAbs);
      }
      if (!input.emit_html) pyArgs.push('--json');
      const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
      const res = spawnSync(exe, pyArgs, {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (res.status !== 0) {
        throw new Error((res.stderr || res.stdout || 'financial checkup failed').trim());
      }
      const jsonMatch = /^\s*json:\s*(.+)$/m.exec(res.stdout || '');
      const htmlMatch = /^\s*html:\s*(.+)$/m.exec(res.stdout || '');
      const jsonPath = jsonMatch ? jsonMatch[1].trim() : null;
      const htmlPath = htmlMatch ? htmlMatch[1].trim() : null;
      const report = jsonPath && fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : null;
      return {
        ok: true,
        summary_text: (res.stdout || '').trim(),
        json_path: jsonPath ? sandbox.toRelative(jsonPath) : null,
        html_path: htmlPath ? sandbox.toRelative(htmlPath) : null,
        report,
      };
    }),

    mk('equity_valuation_percentile', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const dataAbs = sandbox.resolve(input.data_path || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(dataAbs);
      if (fs.statSync(dataAbs).isDirectory()) {
        return { ok: true, empty: true, message: 'Directory contains no valuation input file.' };
      }
      const outDir = sandbox.resolve(input.out_dir || 'reports', { mustExist: false, allowRoot: false });
      fs.mkdirSync(outDir, { recursive: true });
      const pyArgs = ['-B', VAL_SCRIPT, '--data', dataAbs, '--out', outDir];
      if (!input.emit_html) pyArgs.push('--json');
      const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
      const res = spawnSync(exe, pyArgs, {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (res.status !== 0) {
        throw new Error((res.stderr || res.stdout || 'valuation percentile checkup failed').trim());
      }
      const jsonMatch = /^\s*json:\s*(.+)$/m.exec(res.stdout || '');
      const htmlMatch = /^\s*html:\s*(.+)$/m.exec(res.stdout || '');
      const jsonPath = jsonMatch ? jsonMatch[1].trim() : null;
      const htmlPath = htmlMatch ? htmlMatch[1].trim() : null;
      const report = jsonPath && fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : null;
      return {
        ok: true,
        summary_text: (res.stdout || '').trim(),
        json_path: jsonPath ? sandbox.toRelative(jsonPath) : null,
        html_path: htmlPath ? sandbox.toRelative(htmlPath) : null,
        report,
      };
    }),

    mk('equity_valuation_to_contract', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const inAbs = sandbox.resolve(input.in_csv_path, { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(inAbs);
      const pyArgs = ['-B', CONTRACT_SCRIPT, '--in', inAbs];
      if (input.code) pyArgs.push('--code', String(input.code));
      if (input.name) pyArgs.push('--name', String(input.name));
      if (input.industry) pyArgs.push('--industry', String(input.industry));
      if (input.source) pyArgs.push('--source', String(input.source));
      let outAbs = null;
      if (input.dry_run) {
        pyArgs.push('--dry-run');
      } else {
        outAbs = sandbox.resolve(input.out_json_path || 'valuation_contract.json', { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        pyArgs.push('--out', outAbs);
      }
      const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
      const res = spawnSync(exe, pyArgs, {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (res.status !== 0) {
        throw new Error((res.stderr || res.stdout || 'to_contract failed').trim());
      }
      return {
        ok: true,
        stdout: (res.stdout || '').trim(),
        out_json_path: outAbs ? sandbox.toRelative(outAbs) : null,
      };
    }),
  ];
}
