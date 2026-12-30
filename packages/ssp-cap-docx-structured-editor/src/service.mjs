/**
 * SSP Service Adapter for ssp-cap-docx-structured-editor
 * Binds manifest tool declarations to sandboxed Python docx_lab_plugin.cli strictly inside --data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const PY_CORE_DIR = path.join(PKG_ROOT, 'src', 'core');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function resolvePythonBin(pythonBin = null) {
  if (typeof pythonBin === 'string' && pythonBin.trim().length > 0) return pythonBin.trim();
  if (typeof process.env.SSP_PYTHON === 'string' && process.env.SSP_PYTHON.trim().length > 0) {
    return process.env.SSP_PYTHON.trim();
  }
  return 'python3';
}

function resolveDocxPath(sandbox, userPath, { allowRoot = false } = {}) {
  if (typeof userPath !== 'string' || userPath.trim().length === 0) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Path parameter must be a non-empty string.');
  }
  const trimmed = userPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory expansion (~) is forbidden: ${userPath}`);
  }
  return sandbox.resolve(trimmed, { mustExist: false, allowRoot });
}

function listDocxInDir(dirPath, sandbox) {
  const files = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    sandbox.assertNoSymlinkEscape(full);
    if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.docx') {
      files.push({
        file: sandbox.toRelative(full),
        bytes: fs.statSync(full).size,
      });
    }
  }
  return files;
}

function scanOutlineForPromptInjection(outline, sandbox) {
  const flags = [];
  if (!Array.isArray(outline)) return flags;
  for (const item of outline) {
    if (typeof item?.text === 'string' && item.text.length > 0) {
      const check = sandbox.sanitizeUntrustedText(item.text, { field: `p:${item.p ?? '?'}` });
      if (check.flagged) flags.push(...check.flags);
    }
    if (Array.isArray(item?.cells)) {
      item.cells.forEach((row, rIdx) => {
        if (!Array.isArray(row)) return;
        row.forEach((cell, cIdx) => {
          if (typeof cell === 'string' && cell.length > 0) {
            const check = sandbox.sanitizeUntrustedText(cell, { field: `t:${item.table ?? '?'}[${rIdx},${cIdx}]` });
            if (check.flagged) flags.push(...check.flags);
          }
        });
      });
    }
  }
  return flags;
}

function runDocxCli(cliArgs, { sandbox, pythonBin, stdinJson = null }) {
  const pyBin = resolvePythonBin(pythonBin);
  const res = spawnSync(pyBin, ['-m', 'docx_lab_plugin.cli', ...cliArgs], {
    cwd: sandbox.root,
    encoding: 'utf8',
    input: stdinJson !== null ? JSON.stringify(stdinJson) : undefined,
    timeout: 60000,
    maxBuffer: 20 * 1024 * 1024,
    env: {
      ...process.env,
      PYTHONPATH: PY_CORE_DIR,
      HOME: sandbox.root,
      PYTHONIOENCODING: 'utf-8',
    },
  });

  if (res.error) {
    const err = new Error(`Failed executing Python engine (${pyBin}): ${res.error.message}`);
    err.code = 'E_PYTHON_EXEC';
    throw err;
  }

  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || `exit code ${res.status}`).trim();
    if (/E_SANDBOX_VIOLATION/i.test(detail)) {
      throw new SandboxError('E_SANDBOX_VIOLATION', detail);
    }
    const err = new Error(detail);
    err.code = 'E_DOCX_ERROR';
    throw err;
  }

  try {
    return JSON.parse((res.stdout || '').trim());
  } catch (parseErr) {
    const err = new Error(`Malformed JSON output from Python docx engine: ${parseErr.message}`);
    err.code = 'E_DOCX_OUTPUT';
    throw err;
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));

  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      handler,
    };
  };

  return [
    mkTool('inspect_docx_structure', async (args, { sandbox, pythonBin }) => {
      if (!args || typeof args.docx_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: docx_path');
      }
      const resolved = resolveDocxPath(sandbox, args.docx_path, { allowRoot: true });

      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        const files = listDocxInDir(resolved, sandbox);
        return {
          ok: true,
          mode: 'directory_listing',
          directory: sandbox.toRelative(resolved),
          files,
          page_setup: {},
          default_fonts: {},
          outline: [],
          form: {},
          prompt_injection_flags: [],
        };
      }

      if (!fs.existsSync(resolved)) {
        const err = new Error(`DOCX file not found: ${args.docx_path}`);
        err.code = 'E_NOT_FOUND';
        throw err;
      }
      sandbox.assertNoSymlinkEscape(resolved);

      const maxItems = args.max_items === undefined ? 400 : Number(args.max_items);
      if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 2000) {
        throw new Error('max_items must be an integer between 1 and 2000');
      }

      const raw = runDocxCli(['inspect', resolved, '--max-items', String(maxItems)], { sandbox, pythonBin });
      const flags = scanOutlineForPromptInjection(raw.outline, sandbox);

      return {
        ok: true,
        file: sandbox.toRelative(resolved),
        page_setup: { sections: raw.sections || [] },
        default_fonts: raw.default_font || {},
        paragraphs: raw.paragraphs ?? 0,
        tables: raw.tables ?? 0,
        outline: raw.outline || [],
        headers_footers: raw.headers_footers || [],
        form: raw.form || {},
        prompt_injection_flags: flags,
      };
    }),

    mkTool('edit_docx_inplace', async (args, { sandbox, pythonBin }) => {
      if (!args || typeof args.input_path !== 'string' || typeof args.output_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameters: input_path, output_path');
      }
      const resolvedIn = resolveDocxPath(sandbox, args.input_path, { allowRoot: false });
      const resolvedOut = resolveDocxPath(sandbox, args.output_path, { allowRoot: false });

      if (!Array.isArray(args.operations) || args.operations.length === 0) {
        throw new Error('operations must be a non-empty array');
      }
      if (!fs.existsSync(resolvedIn)) {
        const err = new Error(`Input DOCX file not found: ${args.input_path}`);
        err.code = 'E_NOT_FOUND';
        throw err;
      }
      sandbox.assertNoSymlinkEscape(resolvedIn);

      const cliArgs = [
        'edit',
        resolvedIn,
        '-',
        '-o',
        resolvedOut,
        '--base-dir',
        sandbox.root,
      ];
      if (args.overwrite === true) cliArgs.push('--overwrite');

      const raw = runDocxCli(cliArgs, {
        sandbox,
        pythonBin,
        stdinJson: { operations: args.operations },
      });

      const opResults = Array.isArray(raw.results) ? raw.results : [];
      return {
        ok: true,
        output_path: sandbox.toRelative(resolvedOut),
        operations_applied: opResults.length,
        results: opResults,
        warnings: [],
      };
    }),

    mkTool('create_docx_from_spec', async (args, { sandbox, pythonBin }) => {
      if (!args || typeof args.output_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: output_path');
      }
      const resolvedOut = resolveDocxPath(sandbox, args.output_path, { allowRoot: false });
      if (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) {
        throw new Error('spec must be a DocSpec JSON object');
      }

      const cliArgs = [
        'create',
        '-',
        '-o',
        resolvedOut,
        '--base-dir',
        sandbox.root,
      ];
      if (args.overwrite === true) cliArgs.push('--overwrite');

      const raw = runDocxCli(cliArgs, {
        sandbox,
        pythonBin,
        stdinJson: args.spec,
      });

      return {
        ok: true,
        output_path: sandbox.toRelative(resolvedOut),
        stats: {
          blocks: raw.blocks ?? 0,
          elements: raw.elements ?? 0,
          images: raw.images ?? 0,
        },
      };
    }),
  ];
}
