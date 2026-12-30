import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { inspectCache, loadCache, syncSources } from './core/lib/sync.js';
import { queryDeadlinesWithMeta, queryVenue, formatRow } from './core/lib/core.js';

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
      name: 'ccf_venue_deadlines_ops',
      description: map.ccf_venue_deadlines_ops.description,
      inputSchema: map.ccf_venue_deadlines_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedCcfddlDir = null;
        if (typeof input.ccfddl_dir === 'string' && input.ccfddl_dir.length > 0) {
          const r = sandbox.resolve(input.ccfddl_dir, { mustExist: false, allowRoot: true });
          if (r !== sandbox.root) resolvedCcfddlDir = r;
        }

        const ccfDir = path.join(dataDir, 'ccf');
        const action = input.action;
        if (!action) {
          const info = await inspectCache(ccfDir);
          return {
            ok: true,
            action: 'status',
            data: {
              cache_state: info.state,
              record_count: info.cache?.records?.length || 0,
              cache_file: 'ccf/cache.json',
              sandbox_root_ready: true,
            },
          };
        }

        const now = input.now_iso ? Date.parse(input.now_iso) : Date.now();
        let data;

        if (action === 'sync') {
          const sources = [];
          if (resolvedCcfddlDir) {
            sources.push({ id: 'local-ccfddl-dir', type: 'ccfddl-dir', dir: resolvedCcfddlDir });
          } else {
            const url = input.source_url || process.env.CCF_SOURCE_URL;
            if (!url) {
              const err = new Error('source_url (or CCF_SOURCE_URL / ccfddl_dir) is required for sync');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            sources.push({ id: 'custom-json', type: 'json', url });
          }
          const res = await syncSources({ dataDir: ccfDir, sources, now, timeoutMs: 10000 });
          data = {
            refreshed: res.ok === true,
            preserved_stale_cache: !res.ok && Boolean(res.cache?.records?.length > 0),
            record_count: res.cache?.records?.length || 0,
            updated_at: res.cache?.updatedAt || null,
            last_error: res.cache?.lastError || null,
            cache_file: 'ccf/cache.json',
            report: res.report,
          };
        } else if (action === 'inspect_cache') {
          const info = await inspectCache(ccfDir);
          data = {
            state: info.state,
            record_count: info.cache?.records?.length || 0,
            updated_at: info.cache?.updatedAt || null,
            last_error: info.cache?.lastError || null,
            error: info.error || null,
            cache_file: 'ccf/cache.json',
          };
        } else if (action === 'deadlines') {
          const cache = await loadCache(ccfDir);
          if (!cache || !Array.isArray(cache.records)) {
            const err = new Error('CCF cache is empty; run action="sync" first');
            err.code = 'E_CACHE_EMPTY';
            throw err;
          }
          const withinDays = Number.isInteger(input.within_days) ? input.within_days : 90;
          const res = queryDeadlinesWithMeta(cache.records, {
            rank: input.rank || '',
            area: input.category || '',
            days: withinDays,
            now,
          });
          const rows = (res.rows || []).map((r) => {
            const formatted = formatRow(r, { now });
            const deltaMs = Number.isFinite(r.deadline) ? r.deadline - now : null;
            const remainingDays = deltaMs !== null ? Number((deltaMs / 86400000).toFixed(2)) : null;
            return {
              venue: r.venue,
              title: r.title,
              year: r.year,
              rank: r.rank,
              area: r.area,
              timezone: r.timezone,
              deadline_ms: r.deadline,
              remaining_days: remainingDays,
              formatted,
            };
          });
          data = { count: rows.length, rows };
        } else if (action === 'lookup_venue') {
          const cache = await loadCache(ccfDir);
          if (!cache || !Array.isArray(cache.records)) {
            const err = new Error('CCF cache is empty; run action="sync" first');
            err.code = 'E_CACHE_EMPTY';
            throw err;
          }
          const q = String(input.query ?? '').trim();
          if (!q) {
            const err = new Error('query is required for lookup_venue');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const matches = queryVenue(cache.records, q);
          data = {
            query: q,
            found: matches.length > 0,
            count: matches.length,
            matches,
          };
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
