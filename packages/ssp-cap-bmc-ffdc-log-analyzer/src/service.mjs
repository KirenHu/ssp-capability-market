import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DumpStore } from './core/lib/store.js';
import { detectDumpRoot } from './core/lib/detect.js';
import { buildInventory } from './core/lib/inventory.js';
import { SandboxError } from './lib/sandbox.mjs';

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

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  const getStore = (dataDir) => new DumpStore(path.join(dataDir, 'dumps_store'));

  return [
    mk('bmc_dump_ingest', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (typeof input.archive_path !== 'string' || !input.archive_path.trim()) {
        throw new Error('Missing required string parameter: archive_path');
      }
      const abs = sandbox.resolve(input.archive_path, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(abs);
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        const entries = fs.readdirSync(abs).filter((e) => !e.startsWith('.') && e !== 'dumps_store');
        const store = getStore(dataDir);
        if (entries.length === 0) {
          return {
            ok: true,
            dump_id: null,
            status: 'empty_directory',
            message: 'Directory contains no BMC archive or dump files.',
            dumps: store.list(),
          };
        }
        const meta = store.ingestDir(abs, { label: input.label });
        const inv = buildInventory(meta.rootDir);
        return {
          ok: true,
          dump_id: meta.id,
          meta,
          detected: meta.detected,
          inventory_stats: inv.stats,
          prompt_injection_flags: sandbox.sanitizeUntrustedText(meta.label, { field: 'label' }).flags,
        };
      }
      const store = getStore(dataDir);
      const meta = await store.ingestArchive(abs, {
        sourceKind: 'path-archive',
        label: input.label,
        maxTotalBytes: input.max_total_bytes !== undefined ? Number(input.max_total_bytes) : undefined,
        maxFiles: input.max_files !== undefined ? Number(input.max_files) : undefined,
      });
      const inv = buildInventory(meta.rootDir);
      return {
        ok: true,
        dump_id: meta.id,
        meta,
        detected: meta.detected,
        inventory_stats: inv.stats,
        prompt_injection_flags: sandbox.sanitizeUntrustedText(meta.label, { field: 'label' }).flags,
      };
    }),

    mk('bmc_dump_detect', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (typeof input.extracted_dir !== 'string' || !input.extracted_dir.trim()) {
        throw new Error('Missing required string parameter: extracted_dir');
      }
      const abs = sandbox.resolve(input.extracted_dir, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(abs);
      try {
        const detected = detectDumpRoot(abs);
        return {
          ok: true,
          lineage: 'onetree_openbmc',
          root_dir: sandbox.toRelative(detected.rootDir),
          score: detected.score,
          markers: detected.markers,
          hint: detected.hint,
        };
      } catch (err) {
        if (err?.code === 'SPX_NOT_ONETREE' || err?.code === 'NOT_ONETREE') {
          return {
            ok: false,
            lineage: err.code === 'SPX_NOT_ONETREE' ? 'ami_spx_ffdc' : 'unknown',
            code: err.code,
            warning: err.message,
            top_entries: err.topEntries || [],
          };
        }
        throw err;
      }
    }),

    mk('bmc_dump_inventory', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (typeof input.dump_id !== 'string' || !input.dump_id.trim()) {
        throw new Error('Missing required string parameter: dump_id');
      }
      const store = getStore(dataDir);
      const meta = store.get(input.dump_id);
      if (!meta) throw new Error(`Dump not found: ${input.dump_id}`);
      const inv = buildInventory(meta.rootDir);
      return {
        ok: true,
        dump_id: meta.id,
        stats: inv.stats,
        files: inv.files,
        tree: input.include_tree ? inv.tree : null,
        truncated: inv.truncated,
      };
    }),

    mk('bmc_dump_manage', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const store = getStore(dataDir);
      const action = input.action || 'list';
      if (action === 'list') {
        const dumps = store.list();
        return { ok: true, action: 'list', count: dumps.length, dumps };
      }
      if (action === 'get') {
        const detail = store.detail(input.dump_id);
        if (!detail) throw new Error(`Dump not found: ${input.dump_id}`);
        return { ok: true, action: 'get', dump: detail };
      }
      if (action === 'remove') {
        const removed = store.remove(input.dump_id);
        return { ok: true, action: 'remove', dump_id: input.dump_id, removed };
      }
      throw new Error(`Unsupported action: ${action}`);
    }),
  ];
}
