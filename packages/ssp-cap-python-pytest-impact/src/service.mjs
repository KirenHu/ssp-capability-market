import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBridge } from './core/lib/runner.js';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertNotTilde(p, label) {
  if (typeof p === 'string' && p.trim().startsWith('~')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Tilde path expansion is forbidden for ${label}: ${p}`);
  }
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      assertNotTilde(v, k);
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
    mk('pytest_impact_analyze', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      assertNotTilde(input.repo_dir, 'repo_dir');
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);

      let changed = undefined;
      if (Array.isArray(input.changed_files)) {
        changed = input.changed_files.map((cf) => {
          assertNotTilde(cf, 'changed_files');
          const resolvedCf = sandbox.resolve(path.isAbsolute(cf) ? cf : path.join(repoDir, cf), { mustExist: false, allowRoot: false });
          const rel = path.relative(repoDir, resolvedCf).replace(/\\/g, '/');
          if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new SandboxError('E_SANDBOX_VIOLATION', `changed_files entry escapes repo_dir: ${cf}`);
          }
          return rel;
        });
      } else if (!fs.existsSync(path.join(repoDir, '.git'))) {
        changed = [];
      }

      const cacheDir = input.use_cache === false ? null : path.join(dataDir, '.impact_cache');
      const out = await runBridge(
        {
          command: 'analyze',
          repo: repoDir,
          changed,
          base: input.base_ref || null,
          cacheDir,
        },
        { python: pythonBin || process.env.SSP_PYTHON }
      );
      return { ok: true, ...out.result };
    }),

    mk('pytest_impact_query', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      assertNotTilde(input.repo_dir, 'repo_dir');
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const cacheDir = path.join(dataDir, '.impact_cache');
      const action = input.action || 'index';
      if (action === 'clear-cache') {
        const out = await runBridge({ command: 'cache-clean', repo: repoDir, cacheDir }, { python: pythonBin || process.env.SSP_PYTHON });
        return { ok: true, action, ...out.result };
      }
      if (action === 'index') {
        const out = await runBridge({ command: 'doctor', repo: repoDir, cacheDir }, { python: pythonBin || process.env.SSP_PYTHON });
        return { ok: true, action, ...out.result };
      }
      if (action === 'query') {
        if (!input.target_file) throw new Error('target_file is required for action=query');
        assertNotTilde(input.target_file, 'target_file');
        const out = await runBridge(
          { command: 'graph', repo: repoDir, module: input.target_file, direction: 'dependents' },
          { python: pythonBin || process.env.SSP_PYTHON }
        );
        return { ok: true, action, ...out.result };
      }
      throw new Error(`Unsupported action: ${action}`);
    }),
  ];
}
