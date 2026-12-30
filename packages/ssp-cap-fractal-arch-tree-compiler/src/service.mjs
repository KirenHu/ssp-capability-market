/**
 * SSP Service Adapter for ssp-cap-fractal-arch-tree-compiler
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { diffTrees, loadTreeForDiff, safeOutName } from './core/index.js';
import { createNormifyTools } from './core/toolset.js';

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

function getNormifyTool(rootDir, toolName) {
  const list = createNormifyTools({ rootDir });
  const t = list.find((x) => x.name === toolName);
  if (!t) throw new Error(`Internal normify tool not found: ${toolName}`);
  return t;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('arch_tree_validate', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      const absProj = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const entries = fs.readdirSync(absProj);
      if (entries.length === 0) {
        return { ok: true, mode: 'empty_directory_probe', valid: false, project_dir: sandbox.toRelative(absProj), diagnostics: [] };
      }
      let absRepo;
      if (args.repo_root) {
        absRepo = sandbox.resolve(args.repo_root, { mustExist: true, allowRoot: true });
      }
      const tool = getNormifyTool(absProj, 'normify_validate');
      const res = await tool.execute({ dir: absProj, ...(absRepo ? { repoRoot: absRepo } : {}) });
      return res;
    }),

    mkTool('arch_tree_compile_and_render', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.project_dir !== 'string') {
        throw new Error('Missing required string parameter: project_dir');
      }
      const absProj = sandbox.resolve(args.project_dir, { mustExist: true, allowRoot: true });
      const action = String(args.action || 'build').toLowerCase();
      if (action === 'render') {
        const outName = args.out_name || 'architecture.html';
        // Enforce strict safe output filename & sandbox check (block ../escape.html)
        if (typeof outName !== 'string' || outName.includes('/') || outName.includes('\\') || outName.includes('..')) {
          throw new SandboxError('E_SANDBOX_VIOLATION', `Unsafe render out_name rejected: ${outName}`);
        }
        const safe = safeOutName(outName);
        if (!safe) {
          throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid render out_name: ${outName}`);
        }
        const tool = getNormifyTool(absProj, 'normify_render');
        return await tool.execute({ dir: absProj, out: safe });
      }
      const tool = getNormifyTool(absProj, 'normify_build');
      return await tool.execute({ dir: absProj });
    }),

    mkTool('arch_tree_init_and_diff', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const action = String(args?.action || 'init').toLowerCase();
      if (action === 'diff') {
        const beforeAbs = sandbox.resolve(args.before_dir, { mustExist: true, allowRoot: true });
        const afterAbs = sandbox.resolve(args.after_dir, { mustExist: true, allowRoot: true });
        const left = await loadTreeForDiff(beforeAbs);
        const right = await loadTreeForDiff(afterAbs);
        return diffTrees(left, right);
      }
      const absProj = sandbox.resolve(args.project_dir || 'normify-app', { mustExist: false, allowRoot: false });
      fs.mkdirSync(absProj, { recursive: true });
      const tool = getNormifyTool(absProj, 'normify_project_init');
      return await tool.execute({
        dir: absProj,
        root: {
          id: args.root_id || 'app',
          name: { zh: args.name_zh || '核心系统', en: args.name_en || 'Core App' },
          description: { zh: args.desc_zh || '核心架构根模块', en: args.desc_en || 'Core Architecture Root' },
        },
      });
    }),
  ];
}
