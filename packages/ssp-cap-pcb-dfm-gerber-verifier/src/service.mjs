/**
 * SSP Service Adapter for ssp-cap-pcb-dfm-gerber-verifier
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(PKG_ROOT, 'src', 'core', 'scripts');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function runPy(pythonBin, scriptName, scriptArgs, dataDir) {
  const py = pythonBin || process.env.SSP_PYTHON || 'python3';
  const scriptPath = path.join(SCRIPTS_DIR, scriptName);
  const memDir = path.join(dataDir, 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: dataDir,
    PCB_MEMORY_HOME: memDir,
    PYTHONDONTWRITEBYTECODE: '1',
  };
  const res = spawnSync(py, [scriptPath, ...scriptArgs], {
    cwd: dataDir,
    env,
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    exitCode: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function assertPositive(name, val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) {
    const err = new Error(`E_INVALID_PARAM: physical parameter '${name}' must be > 0, got ${val}`);
    err.code = 'E_INVALID_PARAM';
    throw err;
  }
  return n;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('pcb_electrical_calc', async (args, { dataDir, pythonBin }) => {
      if (!args || typeof args.subcommand !== 'string') {
        throw new Error('Missing required string parameter: subcommand');
      }
      const sub = args.subcommand.trim();
      const cliArgs = [sub];

      if (sub === 'width') {
        const current = assertPositive('current', args.current);
        const oz = assertPositive('oz', args.oz ?? 1);
        const dT = assertPositive('dT', args.dT ?? 10);
        const margin = assertPositive('margin', args.margin ?? 1.3);
        const layer = args.layer === 'inner' ? 'inner' : 'outer';
        cliArgs.push(String(current), '--oz', String(oz), '--dT', String(dT), '--layer', layer, '--margin', String(margin));
      } else if (sub === 'current') {
        const width = assertPositive('width', args.width);
        const oz = assertPositive('oz', args.oz ?? 1);
        const dT = assertPositive('dT', args.dT ?? 10);
        const layer = args.layer === 'inner' ? 'inner' : 'outer';
        cliArgs.push(String(width), '--oz', String(oz), '--dT', String(dT), '--layer', layer);
      } else if (sub === 'z0') {
        const w = assertPositive('w', args.w);
        const h = assertPositive('h', args.h);
        const er = assertPositive('er', args.er);
        cliArgs.push(String(w), String(h), String(er));
      } else if (sub === 'zdiff') {
        const w = assertPositive('w', args.w);
        const s = assertPositive('s', args.s);
        const h = assertPositive('h', args.h);
        const er = assertPositive('er', args.er);
        cliArgs.push(String(w), String(s), String(h), String(er));
      } else if (sub === 'zdiff_solve') {
        const target = assertPositive('target', args.target);
        const s = assertPositive('s', args.s);
        const h = assertPositive('h', args.h);
        const er = assertPositive('er', args.er);
        cliArgs.push(String(target), String(s), String(h), String(er));
      } else if (sub === 'area') {
        const w = assertPositive('w', args.w);
        const h = assertPositive('h', args.h);
        const t = assertPositive('t', args.t ?? 0.12);
        cliArgs.push(String(w), String(h), '--t', String(t));
      } else {
        throw new Error(`Unsupported subcommand: ${sub}`);
      }

      const out = runPy(pythonBin, 'pcb_calc.py', cliArgs, dataDir);
      if (out.exitCode !== 0) {
        throw new Error(`pcb_calc.py failed: ${out.stderr || out.stdout}`);
      }
      const nums = (out.stdout.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      return {
        ok: true,
        subcommand: sub,
        result_text: out.stdout,
        parsed: { numbers: nums },
      };
    }),

    mkTool('verify_gerber_dfm', async (args, { dataDir, sandbox, pythonBin }) => {
      if (!args || typeof args.gerber_dir !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: gerber_dir');
      }
      const gerberAbs = sandbox.resolve(args.gerber_dir, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(gerberAbs);
      if (!fs.statSync(gerberAbs).isDirectory()) {
        throw new Error(`gerber_dir is not a directory: ${args.gerber_dir}`);
      }

      // Check all files inside gerber_dir against symlink escape
      const entries = fs.readdirSync(gerberAbs, { withFileTypes: true });
      for (const e of entries) {
        sandbox.assertNoSymlinkEscape(path.join(gerberAbs, e.name));
      }

      const scale = args.scale === undefined ? 50 : Number(args.scale);
      if (!Number.isInteger(scale) || scale < 10 || scale > 100) {
        const err = new Error(`E_INVALID_SCALE: scale must be an integer between 10 and 100 px/mm (preventing raster OOM), got ${args.scale}`);
        err.code = 'E_INVALID_SCALE';
        throw err;
      }
      const margin = args.margin === undefined ? 1 : Number(args.margin);
      if (!Number.isFinite(margin) || margin < 0 || margin > 20) {
        throw new Error(`margin must be between 0 and 20 mm, got ${args.margin}`);
      }

      let outJsonAbs = null;
      if (args.out_json_path !== undefined && args.out_json_path !== null && args.out_json_path !== '') {
        if (typeof args.out_json_path !== 'string') throw new SandboxError('E_SANDBOX_VIOLATION', 'out_json_path must be a string');
        outJsonAbs = sandbox.resolve(args.out_json_path, { mustExist: false, allowRoot: false });
      }

      const gerberFiles = entries.filter((e) => e.isFile() && /\.(gtl|gbl|gts|gbs|gtp|gbp|gto|gbo|gko|gm1|drl|gdd|gbr)$/i.test(e.name));
      if (gerberFiles.length === 0) {
        const emptyReport = {
          empty: true,
          dir: sandbox.toRelative(gerberAbs),
          missing_layers: ['.GTL', '.GBL', '.GTS', '.GTO', '.GKO'],
          warnings: ['No Gerber files found in directory'],
        };
        if (outJsonAbs) {
          fs.mkdirSync(path.dirname(outJsonAbs), { recursive: true });
          fs.writeFileSync(outJsonAbs, JSON.stringify(emptyReport, null, 2) + '\n', 'utf8');
        }
        return {
          ok: true,
          report: emptyReport,
          ...(outJsonAbs ? { out_json_path: sandbox.toRelative(outJsonAbs) } : {}),
        };
      }

      const tmpJsonAbs = outJsonAbs || sandbox.resolve(`.tmp_gerber_${process.pid}_${Date.now()}.json`, { mustExist: false, allowRoot: false });
      fs.mkdirSync(path.dirname(tmpJsonAbs), { recursive: true });
      try {
        const res = runPy(
          pythonBin,
          'gerber_check.py',
          [gerberAbs, '--scale', String(scale), '--margin', String(margin), '--json', tmpJsonAbs, '--quiet'],
          dataDir
        );
        if (fs.existsSync(tmpJsonAbs)) {
          const report = JSON.parse(fs.readFileSync(tmpJsonAbs, 'utf8'));
          report.dir = sandbox.toRelative(gerberAbs);
          if (outJsonAbs) {
            fs.writeFileSync(outJsonAbs, JSON.stringify(report, null, 2) + '\n', 'utf8');
          }
          // Missing GKO outline writes structured diagnostic report with ok=false cleanly (no ZeroDivisionError)
          if (res.exitCode !== 0 && report.ok === false) {
            return {
              ok: false,
              report,
              ...(outJsonAbs ? { out_json_path: sandbox.toRelative(outJsonAbs) } : {}),
            };
          }
          if (res.exitCode !== 0) {
            throw new Error(`gerber_check.py failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
          }
          return {
            ok: true,
            report,
            ...(outJsonAbs ? { out_json_path: sandbox.toRelative(outJsonAbs) } : {}),
          };
        }
        throw new Error(`gerber_check.py failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
      } finally {
        if (!outJsonAbs && fs.existsSync(tmpJsonAbs)) {
          fs.rmSync(tmpJsonAbs, { force: true });
        }
      }
    }),

    mkTool('audit_pcb_snapshot', async (args, { dataDir, sandbox, pythonBin }) => {
      if (!args || typeof args.snapshot_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: snapshot_path');
      }
      const snapAbs = sandbox.resolve(args.snapshot_path, { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(snapAbs);

      let outJsonAbs = null;
      if (args.out_json_path !== undefined && args.out_json_path !== null && args.out_json_path !== '') {
        if (typeof args.out_json_path !== 'string') throw new SandboxError('E_SANDBOX_VIOLATION', 'out_json_path must be a string');
        outJsonAbs = sandbox.resolve(args.out_json_path, { mustExist: false, allowRoot: false });
      }

      const tmpJsonAbs = outJsonAbs || sandbox.resolve(`.tmp_audit_${process.pid}_${Date.now()}.json`, { mustExist: false, allowRoot: false });
      fs.mkdirSync(path.dirname(tmpJsonAbs), { recursive: true });
      try {
        const res = runPy(pythonBin, 'pcb_audit.py', ['--json', tmpJsonAbs, snapAbs], dataDir);
        if (res.exitCode !== 0) {
          throw new Error(`pcb_audit.py failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
        }
        const metrics = JSON.parse(fs.readFileSync(tmpJsonAbs, 'utf8'));
        return {
          ok: true,
          metrics,
          summary_text: res.stdout,
          ...(outJsonAbs ? { out_json_path: sandbox.toRelative(outJsonAbs) } : {}),
        };
      } finally {
        if (!outJsonAbs && fs.existsSync(tmpJsonAbs)) {
          fs.rmSync(tmpJsonAbs, { force: true });
        }
      }
    }),
  ];
}
