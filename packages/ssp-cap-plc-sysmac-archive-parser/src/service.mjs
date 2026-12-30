/**
 * SSP Service Adapter for ssp-cap-plc-sysmac-archive-parser
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  Smc2Archive,
  entityPath,
  findPouBodyEntries,
  findSlwdEntries,
  formatPouBodyReport,
  loadEntityIndex,
  parseRungs,
} from './core/parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const MAX_ARCHIVE_FILE_BYTES = 64 * 1024 * 1024;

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

function loadArchiveFromArgs(args, sandbox) {
  if (args?.archive_base64) {
    const buf = Buffer.from(String(args.archive_base64), 'base64');
    if (buf.length > MAX_ARCHIVE_FILE_BYTES) {
      const err = new Error('Archive exceeds 64 MiB safety limit');
      err.code = 'ARCHIVE_SIZE_LIMIT_EXCEEDED';
      throw err;
    }
    return { archive: new Smc2Archive(buf, 'inline-base64.smc2'), label: 'inline-base64.smc2' };
  }
  if (!args?.archive_path || typeof args.archive_path !== 'string') {
    const err = new Error('Missing archive_path or archive_base64');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  const abs = sandbox.resolve(args.archive_path, { mustExist: true, allowRoot: true });
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    const files = fs.readdirSync(abs).filter((f) => /.(smc2|slr|zip)$/i.test(f));
    return { directoryProbe: { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files } };
  }
  if (st.size > MAX_ARCHIVE_FILE_BYTES) {
    const err = new Error('Archive exceeds 64 MiB safety limit');
    err.code = 'ARCHIVE_SIZE_LIMIT_EXCEEDED';
    throw err;
  }
  return { archive: new Smc2Archive(abs), label: sandbox.toRelative(abs) };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('parse_sysmac_archive', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const loaded = loadArchiveFromArgs(args, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const { archive, label } = loaded;
      try {
        const entityIndex = loadEntityIndex(archive);
        const slwd = findSlwdEntries(archive);
        const pouBodies = findPouBodyEntries(archive, entityIndex);
        const includeSnippets = args?.include_source_snippets !== false;

        const variables = Object.entries(slwd).map(([entry, content]) => ({
          entry,
          line_count: content.split(/\r?\n/).filter(Boolean).length,
          ...(includeSnippets ? { snippet: content.slice(0, 2000) } : {}),
        }));

        const pous = Object.entries(pouBodies).map(([entry, content]) => {
          const base = entry.split('/').pop() || entry;
          const eid = base.replace(/\.xml$/i, '').toLowerCase();
          const info = entityIndex[eid] || null;
          const rungs = parseRungs(content);
          return {
            entry,
            entity_id: eid,
            name: info?.dn || info?.name || eid,
            entity_path: info ? entityPath(entityIndex, eid) : '',
            rung_count: rungs.length,
            ...(includeSnippets ? { report_preview: formatPouBodyReport(archive, entry).slice(0, 2000) } : {}),
          };
        });

        return {
          archive: label,
          entry_count: archive.names().length,
          entity_count: Object.keys(entityIndex).length,
          variable_table_count: variables.length,
          pou_count: pous.length,
          entities: Object.values(entityIndex),
          variable_tables: variables,
          pous,
        };
      } finally {
        archive.close();
      }
    }),

    mkTool('list_sysmac_archive_entries', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const loaded = loadArchiveFromArgs(args, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const { archive, label } = loaded;
      try {
        const entries = [...archive.entries.values()].map((e) => ({
          name: e.name,
          method: e.method,
          compressed_size: e.compressedSize,
          uncompressed_size: e.uncompressedSize,
        }));
        return {
          archive: label,
          entry_count: entries.length,
          safety_limits: {
            max_archive_file_bytes: MAX_ARCHIVE_FILE_BYTES,
            max_entry_decompressed_bytes: MAX_ENTRY_BYTES,
            max_total_decompressed_bytes: MAX_TOTAL_BYTES,
          },
          entries,
        };
      } finally {
        archive.close();
      }
    }),
  ];
}
