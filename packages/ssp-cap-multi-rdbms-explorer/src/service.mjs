/**
 * SSP Service Adapter for ssp-cap-multi-rdbms-explorer
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeError } from './core/lib/config.js';
import { createExplorer } from './core/lib/engine.js';
import { applyRowLimit, assertReadOnlySql } from './core/lib/sql.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const BLOCKED_DRIVERS = new Set(['oracle', 'oracledb', 'postgres', 'postgresql', 'pg']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function scanStrings(obj, sandbox, flags = []) {
  if (typeof obj === 'string') {
    const r = sandbox.sanitizeUntrustedText(obj, { field: 'rdbms_payload' });
    if (r.flagged) flags.push(...r.flags);
    return flags;
  }
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 100)) scanStrings(item, sandbox, flags);
  } else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) scanStrings(v, sandbox, flags);
  }
  return flags;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('rdbms_schema_and_readonly_query', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const driver = String(input.driver || 'sqlite').trim().toLowerCase();
      if (BLOCKED_DRIVERS.has(driver)) {
        const err = new Error(`Driver "${driver}" is permanently disabled due to open-source license compliance policy (R1).`);
        err.code = 'E_DRIVER_BLOCKED_COMPLIANCE';
        throw err;
      }

      const action = String(input.action || 'status').trim().toLowerCase();

      // Handle directory smoke check when sqlite_path points to an empty directory (e.g. '.')
      let sqliteAbs = null;
      if (typeof input.sqlite_path === 'string' && input.sqlite_path.trim() !== '') {
        const resolved = sandbox.resolve(input.sqlite_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(resolved).isDirectory()) {
          const dbs = fs.readdirSync(resolved).filter((f) => /\.(sqlite|sqlite3|db)$/i.test(f)).sort();
          if (dbs.length === 0 || !input.action) {
            return {
              ok: true,
              mode: 'directory_inspect',
              directory: sandbox.toRelative(resolved),
              sqlite_files: dbs,
              supported_drivers: ['sqlite', 'mysql', 'sqlserver'],
              blocked_drivers: ['oracle', 'postgres'],
              prompt_injection_flags: [],
            };
          }
          sqliteAbs = sandbox.resolve(path.join(input.sqlite_path, dbs[0]), { mustExist: true, allowRoot: false });
        } else {
          sandbox.assertNoSymlinkEscape(resolved);
          sqliteAbs = resolved;
        }
      }

      if (action === 'status') {
        return {
          ok: true,
          mode: 'local_status',
          supported_drivers: ['sqlite', 'mysql', 'sqlserver'],
          blocked_drivers: ['oracle', 'postgres'],
          read_only_enforced: true,
          prompt_injection_flags: [],
        };
      }

      let connDescriptor;
      if (driver === 'sqlite') {
        if (!sqliteAbs) throw new Error('sqlite_path is required for sqlite driver');
        connDescriptor = { driver: 'sqlite', path: sqliteAbs, readOnly: true };
      } else {
        const c = input.connection && typeof input.connection === 'object' ? input.connection : {};
        connDescriptor = { ...c, driver, readOnly: true };
      }

      const explorer = createExplorer({
        connections: { active: connDescriptor },
        defaultConnection: 'active',
        readOnly: true,
        allowQuery: true,
        maxRows: input.limit ?? 500,
      });

      try {
        let result;
        if (action === 'overview' || action === 'tables') {
          result = await explorer.overview({ connection: 'active' }, dataDir);
        } else if (action === 'schema' || action === 'describe') {
          result = await explorer.schema({ connection: 'active', ...(input.table ? { tables: [String(input.table)] } : {}) }, dataDir);
        } else if (action === 'profile' || action === 'stats') {
          result = await explorer.profile({ connection: 'active', tables: input.table ? [String(input.table)] : undefined }, dataDir);
        } else if (action === 'relationships') {
          result = await explorer.relationships({ connection: 'active' }, dataDir);
        } else if (action === 'query') {
          const safeSql = assertReadOnlySql(String(input.sql || ''));
          result = await explorer.query({ connection: 'active', sql: safeSql, limit: input.limit ?? 100 }, dataDir);
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }
        const flags = scanStrings(result, sandbox);
        return { ok: true, driver, action, result, prompt_injection_flags: flags };
      } catch (err) {
        const safeErr = new Error(sanitizeError(err, connDescriptor));
        safeErr.code = err?.code || 'E_RDBMS_ERROR';
        throw safeErr;
      }
    }),
  ];
}

export { applyRowLimit, assertReadOnlySql, sanitizeError };
