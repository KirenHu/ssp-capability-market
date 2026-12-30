/**
 * SSP Service Adapter for ssp-cap-structured-diagram-renderer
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
  const env = { ...process.env, HOME: dataDir, PYTHONDONTWRITEBYTECODE: '1' };
  const res = spawnSync(py, [scriptPath, ...scriptArgs], {
    cwd: dataDir,
    env,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    exitCode: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function collectStringsForPi(obj, sandbox, flags, field = 'spec', depth = 0) {
  if (depth > 5 || obj === null || obj === undefined) return;
  if (typeof obj === 'string') {
    if (obj.length >= 10) {
      const chk = sandbox.sanitizeUntrustedText(obj, { field });
      if (chk.flagged) flags.push(...chk.flags);
    }
    return;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < Math.min(obj.length, 100); i += 1) {
      collectStringsForPi(obj[i], sandbox, flags, `${field}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      collectStringsForPi(v, sandbox, flags, `${field}.${k}`, depth + 1);
    }
  }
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
    mkTool('render_structured_diagram', async (args, { dataDir, sandbox, pythonBin }) => {
      const a = args && typeof args === 'object' ? args : {};

      // Explicitly reject headless-disabled PNG browser export
      if (a.out_png_path) {
        const err = new Error('E_HEADLESS_SVG_ONLY: PNG rasterization via local browser is disabled in headless offline container; use out_svg_path instead.');
        err.code = 'E_HEADLESS_SVG_ONLY';
        throw err;
      }

      // Validate ALL sandbox paths first so traversal always throws E_SANDBOX_VIOLATION
      let specAbs = null;
      if (a.spec_path !== undefined && a.spec_path !== null && a.spec_path !== '') {
        if (typeof a.spec_path !== 'string') throw new SandboxError('E_SANDBOX_VIOLATION', 'spec_path must be a string');
        specAbs = sandbox.resolve(a.spec_path, { mustExist: true, allowRoot: true });
        sandbox.assertNoSymlinkEscape(specAbs);
        if (fs.statSync(specAbs).isDirectory() && !a.spec && !a.out_html_path) {
          const specFiles = fs.readdirSync(specAbs).filter((f) => f.endsWith('.json')).sort();
          return {
            ok: true,
            mode: 'directory_probe',
            spec_files: specFiles,
            out_html_path: null,
            out_svg_path: null,
            self_check: null,
            comprehension: null,
            prompt_injection_flags: [],
          };
        }
      }

      if (typeof a.out_html_path !== 'string' || !a.out_html_path.trim()) {
        throw new Error('Missing required string parameter: out_html_path');
      }
      const outHtmlAbs = sandbox.resolve(a.out_html_path, { mustExist: false, allowRoot: false });

      let outSvgAbs = null;
      if (a.out_svg_path !== undefined && a.out_svg_path !== null && a.out_svg_path !== '') {
        if (typeof a.out_svg_path !== 'string') throw new SandboxError('E_SANDBOX_VIOLATION', 'out_svg_path must be a string');
        outSvgAbs = sandbox.resolve(a.out_svg_path, { mustExist: false, allowRoot: false });
      }

      // Prepare spec JSON file inside sandbox
      let tempSpecAbs = null;
      let specObj = null;
      try {
        if (specAbs) {
          specObj = JSON.parse(fs.readFileSync(specAbs, 'utf8'));
        } else if (a.spec && typeof a.spec === 'object') {
          specObj = a.spec;
          tempSpecAbs = sandbox.resolve(`.tmp_spec_${process.pid}_${Date.now()}.json`, { mustExist: false, allowRoot: false });
          fs.writeFileSync(tempSpecAbs, JSON.stringify(specObj, null, 2), 'utf8');
        } else {
          throw new Error('Either spec_path or spec object is required');
        }

        const flags = [];
        collectStringsForPi(specObj, sandbox, flags);

        fs.mkdirSync(path.dirname(outHtmlAbs), { recursive: true });
        const inputSpecFile = specAbs || tempSpecAbs;
        const renderRes = runPy(pythonBin, 'render.py', [inputSpecFile, '-o', outHtmlAbs, '--json'], dataDir);
        if (renderRes.exitCode !== 0) {
          throw new Error(`render.py failed (exit ${renderRes.exitCode}): ${renderRes.stderr || renderRes.stdout}`);
        }
        let renderMeta = null;
        try {
          renderMeta = JSON.parse(renderRes.stdout);
        } catch {
          renderMeta = { stdout: renderRes.stdout };
        }

        let outSvgRel = null;
        if (outSvgAbs) {
          fs.mkdirSync(path.dirname(outSvgAbs), { recursive: true });
          const expRes = runPy(pythonBin, 'export.py', [outHtmlAbs, '--svg', outSvgAbs], dataDir);
          if (expRes.exitCode !== 0) {
            throw new Error(`export.py --svg failed (exit ${expRes.exitCode}): ${expRes.stderr || expRes.stdout}`);
          }
          outSvgRel = sandbox.toRelative(outSvgAbs);
        }

        let selfCheck = null;
        let comprehension = null;
        if (a.run_checks !== false) {
          const scRes = runPy(pythonBin, 'self_check.py', ['--offline', outHtmlAbs], dataDir);
          selfCheck = {
            passed: scRes.exitCode === 0,
            exit_code: scRes.exitCode,
            output: scRes.stdout || scRes.stderr,
          };
          const ccRes = runPy(pythonBin, 'comprehension_check.py', ['--json', outHtmlAbs], dataDir);
          let ccParsed = null;
          try { ccParsed = JSON.parse(ccRes.stdout); } catch {}
          comprehension = {
            passed: ccRes.exitCode === 0,
            exit_code: ccRes.exitCode,
            report: ccParsed || ccRes.stdout || ccRes.stderr,
          };
        }

        return {
          ok: true,
          out_html_path: sandbox.toRelative(outHtmlAbs),
          out_svg_path: outSvgRel,
          render_meta: renderMeta,
          self_check: selfCheck,
          comprehension,
          prompt_injection_flags: flags,
        };
      } finally {
        if (tempSpecAbs && fs.existsSync(tempSpecAbs)) {
          fs.rmSync(tempSpecAbs, { force: true });
        }
      }
    }),

    mkTool('extract_diagram_ir', async (args, { dataDir, sandbox, pythonBin }) => {
      if (!args || typeof args.source_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: source_path');
      }
      const srcAbs = sandbox.resolve(args.source_path, { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(srcAbs);

      const format = String(args.format || '').trim().toLowerCase();
      const scriptByFmt = {
        drawio: 'drawio_extract.py',
        excalidraw: 'excalidraw_extract.py',
        mermaid: 'mermaid_extract.py',
      };
      const script = scriptByFmt[format];
      if (!script) {
        throw new Error(`Unsupported format '${args.format}'. Expected: drawio, excalidraw, mermaid.`);
      }

      const res = runPy(pythonBin, script, ['--json', srcAbs], dataDir);
      if (res.exitCode !== 0) {
        throw new Error(`${script} failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
      }
      let ir;
      try {
        ir = JSON.parse(res.stdout);
      } catch {
        throw new Error(`${script} returned non-JSON output: ${res.stdout.slice(0, 400)}`);
      }
      const flags = [];
      collectStringsForPi(ir, sandbox, flags, 'ir');

      return {
        ok: true,
        format,
        source_path: sandbox.toRelative(srcAbs),
        ir,
        prompt_injection_flags: flags,
      };
    }),
  ];
}
