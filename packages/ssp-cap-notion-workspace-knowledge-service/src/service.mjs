import './lib/quiet_sqlite.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  NotionCommandRuntime,
  assertActiveIndexBinding,
  defaultNotionTransportFactory,
  openIndexStore,
  readNotionPage,
  resolveConfig,
  resolveConfigForTest,
  searchNotionIndex,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function scrubToken(msg, token) {
  if (!token) return String(msg ?? '');
  return String(msg ?? '').split(token).join('[REDACTED]');
}

function parseRootPages(input) {
  if (Array.isArray(input.root_pages) && input.root_pages.length > 0) return input.root_pages.map(String);
  const envRoots = (process.env.NOTION_ROOT_PAGES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return envRoots;
}

function buildConfig(input, dataDir) {
  const indexPath = path.join(dataDir, 'notion-knowledge', 'index.sqlite');
  const rawBase = input.base_url || process.env.NOTION_API_BASE || 'https://api.notion.com';
  const rootPages = parseRootPages(input);
  const raw = { baseUrl: rawBase, indexPath, rootPages };
  // Allow loopback http://127.0.0.1 / localhost explicitly while still rejecting non-loopback http://!
  const isHttp = typeof rawBase === 'string' && rawBase.trim().toLowerCase().startsWith('http://');
  return isHttp ? resolveConfigForTest(raw, { dataDir }) : resolveConfig(raw, { dataDir });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const def = manifest.tools[0];

  return [
    {
      name: def.name,
      description: def.description,
      inputSchema: def.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        process.env.SSP_DATA_DIR = dataDir;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const action = input.action || 'status';
        const token = process.env.NOTION_API_KEY || '';
        const cfg = buildConfig(input, dataDir);
        const store = openIndexStore(cfg.indexPath);

        try {
          if (action === 'status') {
            const rt = new NotionCommandRuntime({
              store,
              config: cfg,
              resolveToken: async () => token || undefined,
              transportFactory: defaultNotionTransportFactory(cfg),
            });
            const st = rt.status();
            return {
              ok: true,
              action,
              data: {
                indexed_pages: store.countPages(),
                workspace: store.getState('active_workspace_name') || null,
                last_success_at: store.getState('last_success_at') || null,
                last_failure_at: store.getState('last_failure_at') || null,
                summary: st.text,
              },
            };
          }

          if (action === 'sync') {
            if (!token) throw new Error('NOTION_API_KEY is required for sync');
            if (cfg.rootPages.length === 0) throw new Error('root_pages (or NOTION_ROOT_PAGES) is required for sync');
            const rt = new NotionCommandRuntime({
              store,
              config: cfg,
              resolveToken: async () => token,
              transportFactory: defaultNotionTransportFactory(cfg),
            });
            const res = await rt.runSync();
            if (res.kind !== 'success') {
              throw new Error(scrubToken(res.text, token));
            }
            return {
              ok: true,
              action,
              data: {
                summary: res.text,
                indexed_pages: store.countPages(),
                last_success_at: store.getState('last_success_at') || null,
              },
            };
          }

          if (action === 'search') {
            const binding = await assertActiveIndexBinding(store, cfg.rootPages, async () => token || undefined);
            const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 50);
            const out = searchNotionIndex(store, String(input.query || ''), limit, 240, binding.lastSuccessAt, false);
            const pi = sanitizeUntrustedText(JSON.stringify(out)).flags;
            return {
              ok: true,
              action,
              data: out,
              ...(pi.length > 0 ? { security_warnings: pi } : {}),
            };
          }

          if (action === 'read') {
            const binding = await assertActiveIndexBinding(store, cfg.rootPages, async () => token || undefined);
            const maxChars = Math.min(Math.max(Number(input.max_chars) || 20000, 100), 200000);
            const out = readNotionPage(store, String(input.page_id || ''), 1, 500, maxChars, binding.lastSuccessAt);
            const pi = sanitizeUntrustedText(out.content || '').flags;
            return {
              ok: true,
              action,
              data: out,
              ...(pi.length > 0 ? { security_warnings: pi } : {}),
            };
          }

          throw new Error(`Unsupported Notion action: ${action}`);
        } catch (err) {
          const clean = new Error(scrubToken(err?.message || String(err), token));
          clean.code = err?.code || 'E_NOTION_ERROR';
          if (err?.status) clean.status = err.status;
          throw clean;
        } finally {
          store.close();
        }
      },
    },
  ];
}
