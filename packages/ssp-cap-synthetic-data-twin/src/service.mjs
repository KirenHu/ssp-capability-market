import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDataTwinService } from './core/server/service.mjs';
import { computeTwinOutputPath } from './core/server/formats.mjs';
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
    mk('data_twin_profile', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.input_path !== 'string') {
        throw new Error('input_path string is required.');
      }
      const absIn = sandbox.resolve(args.input_path, { mustExist: true });
      if (fs.statSync(absIn).isDirectory()) {
        return { ok: true, directory: sandbox.toRelative(absIn), rowCount: 0, columns: [], note: 'Directory supplied; specify a CSV/TSV/JSONL/JSON file.' };
      }
      const svc = createDataTwinService({
        storageDir: path.join(sandbox.root, '.twin_store'),
        defaultCwd: sandbox.root,
      });
      try {
        const res = svc.profileFile({ inputPath: absIn });
        const piFlags = [];
        for (const col of res.columns || []) {
          const s = sanitizeUntrustedText(col.name, { field: 'column_name' });
          if (s.flagged) piFlags.push(...s.flags);
        }
        return { ...res, prompt_injection_flags: piFlags };
      } catch (err) {
        return { ok: false, error: 'parse_error', message: err instanceof Error ? err.message : String(err), columns: [] };
      }
    }),

    mk('data_twin_synthesize', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.input_path !== 'string') {
        throw new Error('input_path string is required.');
      }
      const absIn = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: false });
      let absOut = '';
      if (args.output_path !== undefined && args.output_path !== '') {
        absOut = sandbox.resolve(args.output_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
      } else {
        const defaultOut = computeTwinOutputPath(absIn);
        absOut = sandbox.resolve(defaultOut, { mustExist: false, allowRoot: false });
      }
      const svc = createDataTwinService({
        storageDir: path.join(sandbox.root, '.twin_store'),
        defaultCwd: sandbox.root,
      });
      try {
        const res = svc.synthesizeFile({
          inputPath: absIn,
          outputPath: absOut,
          targetRows: args.target_rows ?? null,
        });
        if (!res.ok) return { ...res, outputPath: null, rowCount: 0, piiColumnsSynthesized: [] };
        const piiCols = (res.scorecard?.columns || [])
          .filter((c) => c.piiType && c.piiType !== 'none' && c.piiType !== 'general')
          .map((c) => c.name);
        return {
          ...res,
          outputPath: res.twinPath,
          rowCount: res.scorecard?.twinRows ?? res.scorecard?.rowCount ?? 0,
          piiColumnsSynthesized: piiCols,
        };
      } catch (err) {
        return { ok: false, error: 'parse_error', message: err instanceof Error ? err.message : String(err), outputPath: null };
      }
    }),
  ];
}
