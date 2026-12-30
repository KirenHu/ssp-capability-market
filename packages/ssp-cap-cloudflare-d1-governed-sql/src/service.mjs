import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { resolveConfig } from './core/lib/config.js';
import { D1Adapter } from './core/lib/adapters.js';
import { assertReadQuery } from './core/lib/tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const ACCOUNT_RE = /^[0-9a-f]{32}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'cloudflare_d1_governed_sql',
      description: map.cloudflare_d1_governed_sql.description,
      inputSchema: map.cloudflare_d1_governed_sql.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        const apiBase = String(input.api_base || process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.CLOUDFLARE_D1_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN),
              api_base: apiBase,
              readonly_default: true,
              sandbox_root_ready: true,
            },
          };
        }

        const accountId = String(input.account_id || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
        if (!ACCOUNT_RE.test(accountId)) {
          const err = new Error('Invalid Cloudflare account_id (expected 32 hex characters)');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }
        const dbName = String(input.database_name || 'primary').trim();
        const dbId = String(input.database_id || '').trim();

        if (action !== 'list_databases' && !UUID_RE.test(dbId)) {
          const err = new Error('Invalid Cloudflare D1 database_id (expected UUID)');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }

        if (action === 'query_readonly') {
          if (typeof input.sql !== 'string' || !input.sql.trim()) {
            const err = new Error('sql is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          try {
            assertReadQuery(input.sql);
          } catch (e) {
            const err = new Error(e.message);
            err.code = 'E_READONLY_VIOLATION';
            throw err;
          }
        }

        if (action === 'exec_write') {
          if (input.approved !== true) {
            const err = new Error('exec_write requires explicit approved: true');
            err.code = 'E_APPROVAL_REQUIRED';
            throw err;
          }
          if (typeof input.sql !== 'string' || !input.sql.trim()) {
            const err = new Error('sql is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
        }

        const cfg = resolveConfig(
          {
            accountId,
            databases: dbId ? [{ name: dbName, databaseId: dbId, accountId }] : [],
          },
          process.env
        );
        const dbBinding = cfg.databases[0] || { name: dbName, databaseId: dbId, accountId };
        const adapter = new D1Adapter(dbBinding, process.env, { queryTimeoutMs: 15000, execTimeoutMs: 15000 }, apiBase);

        let data;
        if (action === 'list_databases') {
          data = await adapter.listDatabases();
        } else if (action === 'schema') {
          const tables = await adapter.listTables();
          const columnsByTable = {};
          for (const t of tables) {
            columnsByTable[t] = await adapter.describeTable(t);
          }
          data = { database_id: dbId, tables, schema: columnsByTable };
        } else if (action === 'query_readonly') {
          const cleanSql = assertReadQuery(input.sql);
          data = await adapter.query(cleanSql, Array.isArray(input.params) ? input.params : undefined);
        } else if (action === 'exec_write') {
          const changes = await adapter.exec(input.sql, Array.isArray(input.params) ? input.params : undefined);
          data = { changes };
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
