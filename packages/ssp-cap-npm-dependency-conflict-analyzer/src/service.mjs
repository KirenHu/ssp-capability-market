/**
 * SSP Service Adapter for ssp-cap-npm-dependency-conflict-analyzer
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAction } from './core/index.mjs';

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
    mkTool('npm_dep_why', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      const absRoot = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const res = await runAction('why', {
        root: absRoot,
        package: args.package_name ?? '',
        sizes: args.sizes !== false,
      });
      res.root = sandbox.toRelative(absRoot);
      return res;
    }),

    mkTool('npm_dep_dupes', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      const absRoot = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const res = await runAction('dupes', {
        root: absRoot,
        minCopies: args.min_copies,
        sizes: args.sizes !== false,
      });
      res.root = sandbox.toRelative(absRoot);
      return res;
    }),

    mkTool('npm_dep_conflicts_and_fix_plan', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      const action = args.action === 'fix-plan' ? 'fix-plan' : 'conflicts';
      const absRoot = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const res = await runAction(action, {
        root: absRoot,
        maxPackages: args.max_packages,
      });
      res.root = sandbox.toRelative(absRoot);
      return res;
    }),
  ];
}
