import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectDxf, reviewDxfFile, reviewDxfText } from './core/lib/dxf.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('review_dxf_cad_drawing', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const policy = args?.rules || {};
      const maxBytes = args?.max_bytes ?? 10 * 1024 * 1024;
      if (typeof args?.dxf_text === 'string') {
        const res = reviewDxfText({ dxfText: args.dxf_text, policy, maxBytes });
        return { summary: res.drawing, findings: res.issues, passed: res.passed, counts: res.counts };
      }
      if (typeof args?.dxf_path === 'string') {
        const abs = sandbox.resolve(args.dxf_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { summary: { directory: sandbox.toRelative(abs), entityCount: 0 }, findings: [], passed: true };
        }
        const rel = sandbox.toRelative(abs).split(path.sep).join('/');
        const res = await reviewDxfFile({ workspaceRoot: sandbox.root, path: rel, policy, maxBytes });
        return { summary: res.drawing, findings: res.issues, passed: res.passed, counts: res.counts };
      }
      throw new Error('Provide dxf_path or dxf_text.');
    }),

    mk('inspect_dxf_entities', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.dxf_path !== 'string') throw new Error('dxf_path is required.');
      const abs = sandbox.resolve(args.dxf_path, { mustExist: true, allowRoot: false });
      const rel = sandbox.toRelative(abs).split(path.sep).join('/');
      const res = await inspectDxf({ workspaceRoot: sandbox.root, path: rel });
      return {
        layers: res.layers || [],
        entity_counts: res.entityCounts || res.entityTypes || {},
        extents: res.bounds || null,
        summary: res,
      };
    }),
  ];
}
