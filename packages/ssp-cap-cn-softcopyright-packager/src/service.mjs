import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PY_DIR, runPython } from './core/lib/pyrun.js';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPath(v, label, sandbox) {
  if (typeof v !== 'string' || !v.trim()) return;
  if (v.trim().startsWith('~')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Tilde path forbidden for ${label}: ${v}`);
  }
  sandbox.resolve(v, { mustExist: false, allowRoot: true });
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder|docx|image)/i.test(k)) {
      guardPath(v, k, sandbox);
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
    mk('extract_copyright_source_code', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const srcDir = sandbox.resolve(input.source_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(srcDir);
      const entries = fs.readdirSync(srcDir).filter((e) => !e.startsWith('.'));
      if (entries.length === 0 && !input.out_docx) {
        return { ok: true, empty: true, files: 0, total_lines: 0, submitted_lines: 0, pages: 0 };
      }
      const outDocx = sandbox.resolve(input.out_docx || 'source_code.docx', { mustExist: false, allowRoot: false });
      fs.mkdirSync(path.dirname(outDocx), { recursive: true });
      const res = await runPython(
        path.join(PY_DIR, 'srcgen.py'),
        [
          '--base-dir', dataDir,
          '--root', srcDir,
          '--name', String(input.software_name || 'Software'),
          '--version', String(input.version || 'V1.0'),
          '--out', outDocx,
        ],
        undefined,
        pythonBin
      );
      return { ok: true, ...res.payload, docx: sandbox.toRelative(outDocx) };
    }),

    mk('generate_copyright_manual_docx', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const sections = Array.isArray(input.sections) ? input.sections : [];
      for (const sec of sections) {
        if (sec && typeof sec.image === 'string' && sec.image.trim()) {
          guardPath(sec.image, 'section.image', sandbox);
          const resolvedImg = sandbox.resolve(sec.image, { mustExist: false, allowRoot: false });
          if (fs.existsSync(resolvedImg)) sandbox.assertNoSymlinkEscape(resolvedImg);
        }
      }
      const outDocx = sandbox.resolve(input.out_docx || 'manual.docx', { mustExist: false, allowRoot: false });
      fs.mkdirSync(path.dirname(outDocx), { recursive: true });
      const tmpSpec = path.join(dataDir, `.manual_spec_${process.pid}_${Date.now()}.json`);
      const specObj = {
        software_name: String(input.software_name || 'Software'),
        version: String(input.version || 'V1.0'),
        sections,
      };
      fs.writeFileSync(tmpSpec, JSON.stringify(specObj, null, 2), 'utf8');
      try {
        const res = await runPython(
          path.join(PY_DIR, 'manualgen.py'),
          ['--base-dir', dataDir, '--spec', tmpSpec, '--out', outDocx],
          undefined,
          pythonBin
        );
        return { ok: true, ...res.payload, docx: sandbox.toRelative(outDocx) };
      } finally {
        fs.rmSync(tmpSpec, { force: true });
      }
    }),

    mk('generate_copyright_application_info', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const meta = input.metadata || {};
      const srcDir = sandbox.resolve(meta.source_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(srcDir);
      const outPath = sandbox.resolve(input.out_docx || 'apply_info.md', { mustExist: false, allowRoot: false });
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const pyArgs = [
        '--base-dir', dataDir,
        '--root', srcDir,
        '--name', String(meta.software_name || 'Software'),
        '--version', String(meta.version || 'V1.0'),
        '--out', outPath,
      ];
      if (meta.developer) pyArgs.push('--developer', String(meta.developer));
      if (meta.domain) pyArgs.push('--domain', String(meta.domain));
      const res = await runPython(path.join(PY_DIR, 'applyinfo.py'), pyArgs, undefined, pythonBin);
      return { ok: true, ...res.payload, out_path: sandbox.toRelative(outPath) };
    }),
  ];
}
