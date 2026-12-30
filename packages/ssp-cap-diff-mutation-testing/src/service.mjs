import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiffBiteEngine } from './core/engine.js';
import { HistoryStore } from './core/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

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

function collectLocalFiles(repoDir) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', '.tmp-mutants', '.mutation_history', 'dist', 'build']);
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && /\.(?:[cm]?js|[cm]?ts|py)$/.test(e.name)) {
        out.push(path.relative(repoDir, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(repoDir);
  return out;
}

function resolveExplicitFiles(repoDir, files, sandbox) {
  if (Array.isArray(files) && files.length > 0) {
    return files.map((f) => {
      const abs = sandbox.resolve(path.isAbsolute(f) ? f : path.join(repoDir, f), { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(abs);
      return path.relative(repoDir, abs).replace(/\\/g, '/');
    });
  }
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    return collectLocalFiles(repoDir);
  }
  return undefined;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  const makeEngine = (dataDir) => new DiffBiteEngine({
    store: new HistoryStore({ storeDir: path.join(dataDir, '.mutation_history') }),
    sandboxBaseDir: path.join(dataDir, '.tmp-mutants'),
  });

  return [
    mk('mutation_list_mutants', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const files = resolveExplicitFiles(repoDir, input.files, sandbox);
      if (Array.isArray(files) && files.length === 0) {
        return { ok: true, cwd: sandbox.toRelative(repoDir), source: 'empty', changedFiles: [], totalMutants: 0, mutants: [] };
      }
      const engine = makeEngine(dataDir);
      return engine.listMutants({ cwd: repoDir, baseRef: input.base_ref, files });
    }),

    mk('mutation_slop_audit', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const files = resolveExplicitFiles(repoDir, input.files, sandbox);
      if (Array.isArray(files) && files.length === 0) {
        return { ok: true, cwd: sandbox.toRelative(repoDir), totalFindings: 0, healthScore: 100, findings: [] };
      }
      const engine = makeEngine(dataDir);
      return engine.auditSlop({ cwd: repoDir, baseRef: input.base_ref, files });
    }),

    mk('mutation_run_gate', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const files = resolveExplicitFiles(repoDir, input.files, sandbox);
      const engine = makeEngine(dataDir);
      return engine.gate({
        cwd: repoDir,
        baseRef: input.base_ref,
        files,
        testCommand: input.test_cmd,
        minMutationScore: input.min_score,
        timeoutMs: input.timeout_ms,
      });
    }),

    mk('mutation_history', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const engine = makeEngine(dataDir);
      return engine.getHistory(input.limit || 20);
    }),
  ];
}
