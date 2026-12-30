/**
 * SSP Service Adapter for ssp-cap-geo-seo-citability-auditor
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendHistory, generateAssets, readHistory, runCheck, scanDirectory } from './core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('audit_repo_citability', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      process.env.SSP_DATA_DIR = dataDir;
      process.env.SSP_GEO_SEO_STORE_DIR = path.join(dataDir, 'store');
      const absDir = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const { report } = runCheck(absDir);
      let snapshot = null;
      if (args.save_snapshot !== false) {
        snapshot = appendHistory(absDir, report);
      }
      report.target.dir = sandbox.toRelative(absDir);
      return {
        report,
        snapshot_saved: Boolean(snapshot),
        snapshot,
      };
    }),

    mkTool('generate_llms_and_jsonld', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      process.env.SSP_DATA_DIR = dataDir;
      process.env.SSP_GEO_SEO_STORE_DIR = path.join(dataDir, 'store');
      const absDir = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const outDir = args.out_dir
        ? sandbox.resolve(args.out_dir, { mustExist: false, allowRoot: false })
        : path.join(dataDir, 'generated', path.basename(absDir) || 'root');
      const graph = scanDirectory(absDir);
      const res = generateAssets(graph, { outDir, force: true });
      return {
        dir: sandbox.toRelative(res.dir),
        dry_run: res.dryRun,
        files: res.files.map((f) => ({ ...f, path: sandbox.toRelative(f.path) })),
        verification: res.verification,
      };
    }),

    mkTool('list_citability_audit_history', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      process.env.SSP_DATA_DIR = dataDir;
      process.env.SSP_GEO_SEO_STORE_DIR = path.join(dataDir, 'store');
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : 50;
      if (args?.project_id) {
        const absTarget = sandbox.resolve(args.project_id, { mustExist: false, allowRoot: true });
        const history = readHistory(absTarget, limit);
        return { project: sandbox.toRelative(absTarget), count: history.length, history };
      }
      const wsDir = path.join(dataDir, 'store', 'workspaces');
      const all = [];
      if (fs.existsSync(wsDir)) {
        for (const sub of fs.readdirSync(wsDir)) {
          const histPath = path.join(wsDir, sub, 'history.jsonl');
          if (!fs.existsSync(histPath)) continue;
          const entries = fs.readFileSync(histPath, 'utf8').split('\n').filter(Boolean).map((l) => {
            try { return JSON.parse(l); } catch { return null; }
          }).filter(Boolean);
          all.push({ workspace_key: sub, count: entries.length, history: entries.slice(-limit) });
        }
      }
      return { workspace_count: all.length, workspaces: all };
    }),
  ];
}
