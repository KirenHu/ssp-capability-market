import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { ClickHouseGateway, quoteIdentifier } from './core/lib/clickhouse.js';
import { HARD_MAX_ROWS, resolveConfig } from './core/lib/config.js';
import { inspectStatement } from './core/lib/sql-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactPass(text, password) {
  let out = String(text ?? '');
  if (password && password.length >= 2) out = out.split(password).join('***REDACTED***');
  return out;
}

function buildConfig(input) {
  const rawUrl = (typeof input.url === 'string' && input.url.trim())
    ? input.url.trim()
    : (process.env.CLICKHOUSE_URL || '').trim();
  const cfg = resolveConfig({
    url: rawUrl,
    CLICKHOUSE_HOST: rawUrl ? undefined : process.env.CLICKHOUSE_HOST,
    CLICKHOUSE_PORT: rawUrl ? undefined : process.env.CLICKHOUSE_PORT,
    user: input.user || process.env.CLICKHOUSE_USER || 'default',
    password: input.password !== undefined ? input.password : (process.env.CLICKHOUSE_PASSWORD || ''),
    database: input.database || process.env.CLICKHOUSE_DATABASE || 'default',
    readonly: true,
    allowExternalSources: false,
    allowDatabasePrefixes: [],
    maxRows: input.max_rows !== undefined ? Math.min(Math.max(Math.floor(Number(input.max_rows) || 200), 1), HARD_MAX_ROWS) : 200,
  });
  return cfg;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'clickhouse_readonly_olap_query',
      description: map.clickhouse_readonly_olap_query.description,
      inputSchema: map.clickhouse_readonly_olap_query.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const cfg = buildConfig(input);
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { configured: Boolean(cfg.url), hard_max_rows: HARD_MAX_ROWS, readonly: true },
          };
        }

        if (!cfg.url) {
          const err = new Error('ClickHouse URL is not configured (set CLICKHOUSE_URL or pass url).');
          err.code = 'E_NOT_CONFIGURED';
          throw err;
        }

        const requestedRows = Number(input.max_rows ?? cfg.maxRows ?? 200);
        const clampedRows = Number.isFinite(requestedRows)
          ? Math.min(Math.max(Math.floor(requestedRows), 1), HARD_MAX_ROWS)
          : 200;

        const gw = new ClickHouseGateway(cfg);

        try {
          if (action === 'ping') {
            const resp = await fetch(`${cfg.url}/ping`, { signal: AbortSignal.timeout(5000) });
            const text = await resp.text();
            if (!resp.ok) {
              const err = new Error(redactPass(`ClickHouse ping failed (${resp.status}): ${text}`, cfg.password));
              err.status = resp.status;
              throw err;
            }
            return { ok: true, action, data: { alive: true, response: text.trim() } };
          }

          if (action === 'list_databases') {
            const res = await gw.executeMetadataQuery('SHOW DATABASES', { limit: clampedRows, label: 'list_databases' });
            return { ok: true, action, data: { rows: res.rows, count: res.rows.length } };
          }

          if (action === 'list_tables') {
            const db = quoteIdentifier(cfg.database);
            const res = await gw.executeMetadataQuery(`SHOW TABLES FROM ${db}`, { limit: clampedRows, label: 'list_tables' });
            return { ok: true, action, data: { database: cfg.database, rows: res.rows, count: res.rows.length } };
          }

          if (action === 'describe_table') {
            if (!input.table) throw new Error('table is required for describe_table');
            const tbl = quoteIdentifier(String(input.table));
            const res = await gw.executeMetadataQuery(`DESCRIBE TABLE ${tbl}`, { limit: clampedRows, label: 'describe_table' });
            return { ok: true, action, data: { table: input.table, columns: res.rows } };
          }

          if (action === 'query_readonly') {
            const sql = String(input.sql || '').trim();
            if (!sql) throw new Error('sql is required for query_readonly');
            // Explicit defense-in-depth SQL guard check before sending to gateway
            inspectStatement(sql, { allowExternalSources: false });
            const res = await gw.executeUserQuery(sql, { maxRows: clampedRows });
            const pi = sanitizeUntrustedText(JSON.stringify(res.rows || []));
            return {
              ok: true,
              action,
              data: {
                rows: res.rows,
                row_count: res.rows.length,
                max_rows_applied: clampedRows,
                truncated: Boolean(res.truncated),
              },
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          }

          throw new Error(`Unsupported action: ${action}`);
        } catch (err) {
          if (err && typeof err.message === 'string') {
            err.message = redactPass(err.message, cfg.password);
          }
          throw err;
        }
      },
    },
  ];
}
