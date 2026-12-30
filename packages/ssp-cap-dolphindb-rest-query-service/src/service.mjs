import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  createDolphinDBClient,
  DEFAULT_MAX_ROWS,
  MAX_ROWS,
  normalizeServerUrl,
} from './core/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const clientCache = new Map();

function getClient(url, username) {
  const norm = normalizeServerUrl(url);
  const key = `${norm}::${username}`;
  let c = clientCache.get(key);
  if (!c) {
    c = createDolphinDBClient({ url: norm, username, maxRows: MAX_ROWS });
    clientCache.set(key, c);
  }
  return c;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];
  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const rawUrl = input.url || process.env.DOLPHINDB_URL || '';
        if (!input.script) {
          const validUrl = rawUrl ? normalizeServerUrl(rawUrl) : null;
          return {
            ok: true,
            total_rows: 0,
            rows: [],
            status: {
              configured: Boolean(validUrl && process.env.DOLPHINDB_USER && process.env.DOLPHINDB_PASSWORD),
              url: validUrl,
              max_rows: MAX_ROWS,
              sandbox_root_ready: true,
            },
          };
        }

        const url = normalizeServerUrl(rawUrl);
        const username = String(process.env.DOLPHINDB_USER || '').trim();
        const password = process.env.DOLPHINDB_PASSWORD || '';
        const offset = Math.max(0, Math.floor(Number(input.offset ?? 0) || 0));
        const rawLimit = Number(input.limit ?? DEFAULT_MAX_ROWS);
        const limit = Math.min(MAX_ROWS, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_MAX_ROWS));

        const client = getClient(url, username);
        const res = await client.query(String(input.script), { offset, limit, password });
        const rows = Array.isArray(res.rows) ? res.rows : (res.result !== undefined ? [{ result: res.result }] : []);
        const totalRows = typeof res.total === 'number' ? res.total : rows.length;
        const pi = sanitizeUntrustedText(JSON.stringify(rows));
        return {
          ok: true,
          total_rows: totalRows,
          clamped_limit: limit,
          truncated: Boolean(res.hasMore || res.truncated),
          rows,
          raw: res,
          ...(pi.flagged ? { security_warnings: pi.flags } : {}),
        };
      },
    },
  ];
}
