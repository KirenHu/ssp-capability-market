/**
 * SSP Service Adapter for ssp-cap-codegraph-blast-radius
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const ARCHLENS_BIN = path.join(PKG_ROOT, 'src', 'core', 'archlens.cjs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function checkRepoSymlinks(dir, sandbox, visited = new Set(), depth = 0) {
  if (depth > 8) return;
  const realDir = fs.realpathSync(dir);
  if (visited.has(realDir)) return; // Guard against symlink loops!
  visited.add(realDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    const realTarget = sandbox.assertNoSymlinkEscape(full);
    if (e.isDirectory() && !e.isSymbolicLink()) {
      checkRepoSymlinks(full, sandbox, visited, depth + 1);
    } else if (e.isSymbolicLink()) {
      // Symlink pointing inside sandbox is permitted; check if it targets a dir without looping
      try {
        if (fs.statSync(realTarget).isDirectory() && !visited.has(realTarget)) {
          checkRepoSymlinks(realTarget, sandbox, visited, depth + 1);
        }
      } catch {
        // Dangling in-sandbox symlink; ignore cleanly
      }
    }
  }
}

function runArchlens(subArgs, dataDir) {
  const stateDir = path.join(dataDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: dataDir,
    YUNFAN_HOME: dataDir,
    ARCHLENS_HOME: stateDir,
    DO_NOT_TRACK: '1',
    YUNFAN_NO_ATTRIBUTION: '1',
  };
  const res = spawnSync(process.execPath, [ARCHLENS_BIN, ...subArgs], {
    cwd: dataDir,
    env,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 20 * 1024 * 1024,
  });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  let parsed = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }
  if (res.status !== 0 && !parsed) {
    throw new Error(`ArchLens ${subArgs[0]} failed (exit ${res.status}): ${stderr || stdout}`);
  }
  return { exitCode: res.status ?? 0, parsed, stdout, stderr };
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
    mkTool('index_codebase_graph', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.repo_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: repo_path');
      }
      const repoAbs = sandbox.resolve(args.repo_path, { mustExist: true, allowRoot: true });
      if (!fs.statSync(repoAbs).isDirectory()) {
        throw new Error(`repo_path is not a directory: ${args.repo_path}`);
      }
      checkRepoSymlinks(repoAbs, sandbox);

      const cliArgs = ['index', '--repo', repoAbs, '--json'];
      if (args.full !== false) cliArgs.push('--full');
      const out = runArchlens(cliArgs, dataDir);
      const data = out.parsed || {};
      const nodes = Array.isArray(data.modules) ? data.modules : (Array.isArray(data.nodes) ? data.nodes : []);
      const edges = Array.isArray(data.edges) ? data.edges : [];
      return {
        repo_path: sandbox.toRelative(repoAbs),
        nodes,
        edges,
        summary: {
          module_count: nodes.length,
          edge_count: edges.length,
          indexed_at: data.indexedAt || new Date().toISOString(),
        },
        raw: data,
      };
    }),

    mkTool('compute_blast_radius', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.repo_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: repo_path');
      }
      if (typeof args.target_file !== 'string' || !args.target_file.trim()) {
        throw new Error('Missing required string parameter: target_file');
      }
      const repoAbs = sandbox.resolve(args.repo_path, { mustExist: true, allowRoot: true });
      if (!fs.statSync(repoAbs).isDirectory()) {
        throw new Error(`repo_path is not a directory: ${args.repo_path}`);
      }
      checkRepoSymlinks(repoAbs, sandbox);
      // Validate target_file cannot escape repoAbs / tenant sandbox
      const targetRel = args.target_file.trim();
      const targetAbs = sandbox.resolve(path.posix.join(sandbox.toRelative(repoAbs), targetRel), { mustExist: false, allowRoot: false });
      const relInsideRepo = path.relative(repoAbs, targetAbs);
      if (relInsideRepo.startsWith('..') || path.isAbsolute(relInsideRepo)) {
        throw new SandboxError('E_SANDBOX_VIOLATION', `target_file escapes repo_path: ${targetRel}`);
      }
      if (!fs.existsSync(targetAbs)) {
        const err = new Error(`E_TARGET_NOT_FOUND: target_file does not exist inside repo: ${targetRel}`);
        err.code = 'E_TARGET_NOT_FOUND';
        throw err;
      }

      const cliArgs = ['blast', '--repo', repoAbs, '--target', relInsideRepo.replace(/\\/g, '/'), '--json'];
      if (typeof args.symbol === 'string' && args.symbol.trim()) {
        cliArgs.push('--symbol', args.symbol.trim());
      }
      if (args.full !== false) cliArgs.push('--full');
      const out = runArchlens(cliArgs, dataDir);
      const data = out.parsed || {};
      if (out.exitCode !== 0 && data.error) {
        throw new Error(String(data.error));
      }
      return {
        repo_path: sandbox.toRelative(repoAbs),
        target_file: relInsideRepo.replace(/\\/g, '/'),
        impacted_files: Array.isArray(data.affectedModules) ? data.affectedModules : [],
        risk_level: data.riskLevel || 'unknown',
        risk_score: typeof data.riskScore === 'number' ? data.riskScore : 0,
        unmatched_targets: Array.isArray(data.unmatchedTargets) ? data.unmatchedTargets : [],
        summary: data.summary || '',
        raw: data,
      };
    }),

    mkTool('audit_architecture_cycles', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.repo_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: repo_path');
      }
      const repoAbs = sandbox.resolve(args.repo_path, { mustExist: true, allowRoot: true });
      if (!fs.statSync(repoAbs).isDirectory()) {
        throw new Error(`repo_path is not a directory: ${args.repo_path}`);
      }
      checkRepoSymlinks(repoAbs, sandbox);

      const cliArgs = ['audit', '--repo', repoAbs, '--json'];
      if (args.full !== false) cliArgs.push('--full');
      const out = runArchlens(cliArgs, dataDir);
      const data = out.parsed || {};
      return {
        repo_path: sandbox.toRelative(repoAbs),
        cycles: Array.isArray(data.cycles) ? data.cycles : [],
        violations: Array.isArray(data.layerViolations) ? data.layerViolations : [],
        health_score: typeof data.healthScore === 'number' ? data.healthScore : 100,
        raw: data,
      };
    }),
  ];
}
