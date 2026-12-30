import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const EXPORT_PY = path.join(__dirname, 'core', 'scripts', 'export_docx.py');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder|docx)/i.test(k)) {
      if (v.trim().startsWith('~')) throw new SandboxError('E_SANDBOX_VIOLATION', `Tilde path forbidden: ${v}`);
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function normalizeBodyItems(body) {
  if (!Array.isArray(body)) return [];
  return body.map((item) => (typeof item === 'string' ? { text: item } : item)).filter(Boolean);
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
    mk('typeset_cn_official_docx', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);

      if (!input.spec && !input.spec_path) {
        return { ok: true, empty: true, message: 'No official document spec provided.' };
      }

      let specObj;
      if (input.spec_path) {
        const spAbs = sandbox.resolve(input.spec_path, { mustExist: true, allowRoot: true });
        sandbox.assertNoSymlinkEscape(spAbs);
        if (fs.statSync(spAbs).isDirectory()) {
          return { ok: true, empty: true, message: 'No official document spec JSON found in directory.' };
        }
        specObj = JSON.parse(fs.readFileSync(spAbs, 'utf8'));
      } else {
        specObj = { ...input.spec };
      }

      // Explicitly block spec.output if caller did not pass a safe out_docx OR if spec.output tries traversal
      if (typeof specObj.output === 'string' && specObj.output.trim()) {
        // Always check & strip untrusted spec.output so export_docx never uses it!
        if (!input.out_docx) {
          sandbox.resolve(specObj.output, { mustExist: false, allowRoot: false });
        }
        delete specObj.output;
      }

      const outTarget = input.out_docx || 'official_doc.docx';
      const outAbs = sandbox.resolve(outTarget, { mustExist: false, allowRoot: false });
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });

      // Normalize minimal specs safely
      const normalized = { ...specObj };
      if (normalized.body !== undefined) normalized.body = normalizeBodyItems(normalized.body);
      for (const k of Object.keys(normalized)) {
        if (normalized[k] === null) delete normalized[k];
      }

      const tmpSpec = path.join(dataDir, `.gongwen_spec_${process.pid}_${Date.now()}.json`);
      fs.writeFileSync(tmpSpec, JSON.stringify(normalized, null, 2), 'utf8');
      try {
        const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
        const res = spawnSync(exe, ['-B', EXPORT_PY, tmpSpec, '-o', outAbs, '--base-dir', dataDir], {
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
        });
        if (res.status !== 0) {
          throw new Error(`export_docx failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
        }
        const st = fs.statSync(outAbs);
        return {
          ok: true,
          out_docx: sandbox.toRelative(outAbs),
          size_bytes: st.size,
          stdout: (res.stdout || '').trim(),
        };
      } finally {
        fs.rmSync(tmpSpec, { force: true });
      }
    }),

    mk('validate_official_doc_spec', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const spec = input.spec && typeof input.spec === 'object' ? input.spec : {};
      const warnings = [];
      const errors = [];
      if (!spec.title || typeof spec.title !== 'string' || !spec.title.trim()) {
        errors.push('Missing required field: title');
      }
      if (typeof spec.output === 'string' && (spec.output.includes('..') || path.isAbsolute(spec.output))) {
        warnings.push('Untrusted spec.output path will be ignored; supply sandboxed out_docx explicitly.');
      }
      if (!Array.isArray(spec.body) || spec.body.length === 0) {
        warnings.push('Document body is empty.');
      }
      return { ok: errors.length === 0, valid: errors.length === 0, errors, warnings };
    }),
  ];
}
