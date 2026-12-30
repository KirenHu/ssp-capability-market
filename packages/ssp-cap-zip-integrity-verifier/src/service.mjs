import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyZip, listZip, readZip } from './core/lib/verify.js';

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
    mk('zip_verify_integrity', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.zip_path !== 'string') throw new Error('zip_path is required.');
      const absZip = sandbox.resolve(args.zip_path, { mustExist: true });
      if (fs.statSync(absZip).isDirectory()) {
        const zips = fs.readdirSync(absZip).filter((f) => f.toLowerCase().endsWith('.zip'));
        return { ok: true, text: `Directory scan: ${zips.length} .zip file(s) found.`, summary: { files_scanned: zips.length, zip_files: zips } };
      }
      const absSrc = args.source_dir ? sandbox.resolve(args.source_dir, { mustExist: true }) : undefined;
      const res = verifyZip({
        zipPath: absZip,
        sourceDir: absSrc,
        hash: args.hash || 'sha256',
        maxFindings: args.max_findings ?? 40,
        maxTotalBytes: args.max_total_bytes ?? 268435456,
      });
      return {
        ok: res.ok,
        text: res.text,
        summary: {
          truncated: res.truncated ?? false,
          totalFindings: res.totalFindings ?? (res.ok ? 0 : 1),
          maxFindings: res.maxFindings ?? (args.max_findings ?? 40),
        },
      };
    }),

    mk('zip_list_entries', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.zip_path !== 'string') throw new Error('zip_path is required.');
      const absZip = sandbox.resolve(args.zip_path, { mustExist: true, allowRoot: false });
      const text = listZip(absZip);
      try {
        const z = readZip(absZip);
        const entries = z.entries.filter((e) => !e.name.endsWith('/')).map((e) => ({
          name: e.name,
          method: e.method,
          compSize: e.compSize,
          uncompSize: e.uncompSize,
          crc: e.crc.toString(16).padStart(8, '0'),
          encoding: e.encoding,
        }));
        return { ok: true, text, entries };
      } catch {
        return { ok: false, text, entries: [] };
      }
    }),
  ];
}
