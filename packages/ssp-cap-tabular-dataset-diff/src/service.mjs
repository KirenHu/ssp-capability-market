import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotAction, profileAction, diffAction, exportAction } from './core/lib/actions.mjs';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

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
    mk('dataset_snapshot_profile', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const action = args?.action || 'profile';
      if (typeof args?.file !== 'string') throw new Error('file path is required.');
      const absFile = sandbox.resolve(args.file, { mustExist: true });
      if (fs.statSync(absFile).isDirectory()) {
        return { ok: true, action, directory: sandbox.toRelative(absFile), snapshot: null, outPath: null, notes: ['Directory provided; specify a CSV/TSV/JSONL file.'] };
      }
      let absOutDir;
      if (args.out_dir) {
        absOutDir = sandbox.resolve(args.out_dir, { mustExist: false });
      }
      const res = action === 'snapshot'
        ? snapshotAction({ file: absFile, format: args.format, outDir: absOutDir })
        : profileAction({ file: absFile, format: args.format });
      const piFlags = [];
      for (const f of res.snapshot?.fields || []) {
        const s = sanitizeUntrustedText(f.name, { field: 'field_name' });
        if (s.flagged) piFlags.push(...s.flags);
      }
      return {
        ...res,
        outPath: res.outPath ? sandbox.toRelative(res.outPath) : null,
        prompt_injection_flags: piFlags,
      };
    }),

    mk('dataset_diff_and_export', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const action = args?.action || 'diff';
      if (action === 'export') {
        if (typeof args.file !== 'string') throw new Error('file is required for export.');
        const absFile = sandbox.resolve(args.file, { mustExist: true, allowRoot: false });
        const absOut = args.out_path ? sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false }) : undefined;
        const res = exportAction({ file: absFile, outPath: absOut });
        return { ...res, outPath: res.outPath ? sandbox.toRelative(res.outPath) : null };
      }
      if (typeof args?.before !== 'string' || typeof args?.after !== 'string') {
        throw new Error('before and after paths are required for diff.');
      }
      const absBefore = sandbox.resolve(args.before, { mustExist: true, allowRoot: false });
      const absAfter = sandbox.resolve(args.after, { mustExist: true, allowRoot: false });
      const res = diffAction({ before: absBefore, after: absAfter });
      return { ...res, outPath: null };
    }),
  ];
}
