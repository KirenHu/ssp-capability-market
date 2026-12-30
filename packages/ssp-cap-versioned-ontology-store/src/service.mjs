import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './core/lib/store.js';
import { assertReadOnlyStatement, runReadOnlyQuery } from './core/lib/query.js';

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
    mk('commit_ontology_draft', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const op = args?.operation;
      if (!op) throw new Error('operation is required.');
      const store = openStore(path.join(sandbox.root, 'store.db'));
      try {
        if (op === 'status') {
          return { ok: true, status: store.status() };
        }
        if (op === 'list_versions') {
          return { ok: true, versions: store.listVersions() };
        }
        if (op === 'diff_versions') {
          if (!args.from_version || !args.to_version) throw new Error('from_version and to_version are required.');
          return { ok: true, diff: store.diffVersions(args.from_version, args.to_version) };
        }
        if (op === 'commit') {
          const patch = {
            summary: args.summary || 'ontology draft commit',
            nodes: args.nodes || [],
            edges: args.edges || [],
          };
          const version = store.applyPatch(patch, { parentId: args.version_id });
          return { ok: true, version };
        }
        if (op === 'publish') {
          if (!args.version_id) throw new Error('version_id is required to publish.');
          const version = store.publish(args.version_id);
          return { ok: true, version };
        }
        if (op === 'revert') {
          if (!args.version_id) throw new Error('version_id is required to revert.');
          const version = store.revert(args.version_id);
          return { ok: true, version };
        }
        if (op === 'discard') {
          if (!args.version_id) throw new Error('version_id is required to discard.');
          const res = store.discard(args.version_id);
          return { ok: true, version: res };
        }
        throw new Error(`Unsupported operation: ${op}`);
      } finally {
        store.close();
      }
    }),

    mk('resolve_and_search_ontology', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const store = openStore(path.join(sandbox.root, 'store.db'));
      try {
        const active = args?.version_id || store.activeVersion()?.id || store.listVersions()[0]?.id || null;
        if (!active) return { version_id: null, nodes: [], edges: [] };
        const nodes = args?.query
          ? store.search(active, args.query, args.kind, args.limit ?? 20)
          : store.nodes(active, args?.kind).slice(0, args?.limit ?? 20);
        const edges = store.edges(active);
        return { version_id: active, nodes, edges };
      } finally {
        store.close();
      }
    }),

    mk('query_data_source_readonly', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.source_path !== 'string') throw new Error('source_path is required.');
      const absSource = sandbox.resolve(args.source_path, { mustExist: true });
      if (fs.statSync(absSource).isDirectory()) {
        const sources = fs.readdirSync(absSource).filter((f) => /\.(sqlite|db|csv|tsv|json)$/i.test(f));
        return { ok: true, directory: sandbox.toRelative(absSource), sources, columns: [], rows: [], truncated: false };
      }
      const checkedSql = assertReadOnlyStatement(args.sql);
      const res = await runReadOnlyQuery({
        spec: { path: absSource, table: args.table },
        sql: checkedSql,
        limit: args.limit ?? 100,
        timeoutMs: args.timeout_ms ?? 5000,
      });
      return res;
    }),
  ];
}
