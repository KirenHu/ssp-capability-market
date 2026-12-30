import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  setConfigDataDir,
  readConfig,
  writeConfig,
  normalizeConfig,
  siyuanFetch,
  resolvePermission,
  sqlEscape,
  buildArchivePath,
  buildMetadataTable,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'siyuan_knowledge_archive_ops',
      description: map.siyuan_knowledge_archive_ops.description,
      inputSchema: map.siyuan_knowledge_archive_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        setConfigDataDir(dataDir);

        const action = input.action;
        const cfg = readConfig();
        const baseUrl = String(input.base_url || process.env.SIYUAN_BASE_URL || cfg.baseUrl).replace(/\/+$/, '');
        const token = String(process.env.SIYUAN_TOKEN || '').trim();

        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              base_url: baseUrl,
              token_configured: Boolean(token),
              config_file: 'siyuan-archive/config.json',
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'set_permissions') {
          const next = normalizeConfig({ ...cfg, baseUrl, permissions: input.permissions || {} });
          writeConfig(next);
          return { ok: true, action, data: { config_file: 'siyuan-archive/config.json', permissions: next.permissions } };
        }

        const effectiveCfg = { ...cfg, baseUrl };
        let data;

        if (action === 'list_notebooks') {
          data = await siyuanFetch(effectiveCfg, token, '/api/notebook/lsNotebooks', {});
        } else if (action === 'search_blocks') {
          const q = String(input.query ?? '').trim();
          if (!q) throw new Error('query is required');
          const escaped = sqlEscape(q);
          const stmt = `SELECT id, box, hpath, content FROM blocks WHERE content LIKE '%${escaped}%' LIMIT 50`;
          data = await siyuanFetch(effectiveCfg, token, '/api/query/sql', { stmt });
        } else if (action === 'read_doc') {
          if (!input.doc_id) throw new Error('doc_id is required');
          data = await siyuanFetch(effectiveCfg, token, '/api/export/exportMdContent', { id: String(input.doc_id) });
        } else if (action === 'archive_doc') {
          if (input.approved !== true) {
            const err = new Error('archive_doc requires explicit approved: true');
            err.code = 'E_APPROVAL_REQUIRED';
            throw err;
          }
          const nbId = String(input.notebook_id || cfg.defaultNotebook || '').trim();
          if (!nbId) throw new Error('notebook_id is required');
          const archivePath = buildArchivePath(effectiveCfg, cfg.category, String(input.title || '归档'), '');
          const allowed = resolvePermission(cfg.permissions, nbId, archivePath, 'w');
          if (!allowed) {
            const err = new Error(`Notebook ${nbId} does not grant write permission for ${archivePath}`);
            err.code = 'E_PERMISSION_DENIED';
            throw err;
          }
          const meta = buildMetadataTable(String(input.title || '归档'), cfg.category);
          const markdown = `${meta}\n\n${String(input.markdown || '')}`;
          const docId = await siyuanFetch(effectiveCfg, token, '/api/filetree/createDocWithMd', {
            notebook: nbId,
            path: archivePath,
            markdown,
          });
          data = { doc_id: docId, notebook_id: nbId, path: archivePath };
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
        return {
          ok: true,
          action,
          data,
          ...(pi.length > 0 ? { security_warnings: pi } : {}),
        };
      },
    },
  ];
}
