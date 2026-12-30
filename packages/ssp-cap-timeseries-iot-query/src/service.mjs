import './lib/quiet_sqlite.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { validateReadOnlySql, executeQuery } from './core/lib/adapters.js';
import { StudioStore, StudioError, makeId } from './core/lib/store.js';
import { evaluateJsonata } from './core/lib/thing-models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function mapEngineKind(engine) {
  if (engine === 'influxdb' || engine === 'influxdb3') return 'influxdb3';
  return 'tdengine';
}

function getStore(dataDir) {
  const dir = path.join(dataDir, 'iot-studio');
  fs.mkdirSync(dir, { recursive: true });
  return new StudioStore({
    file: path.join(dir, 'store.sqlite'),
    legacyFile: path.join(dir, 'store.json'),
  });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'timeseries_iot_query_and_report',
      description: map.timeseries_iot_query_and_report.description,
      inputSchema: map.timeseries_iot_query_and_report.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { sqlite_store_path: 'iot-studio/store.sqlite', sandbox_root_ready: true },
          };
        }

        const kind = mapEngineKind(input.engine || 'tdengine');
        let data;

        if (action === 'validate_sql') {
          if (typeof input.sql !== 'string' || !input.sql.trim()) {
            throw new StudioError('query-invalid', 'sql is required', 400);
          }
          const cleanSql = validateReadOnlySql(input.sql, { kind, superTable: '' });
          data = { valid: true, engine: kind, normalized_sql: cleanSql };
        } else if (action === 'execute_query') {
          if (typeof input.sql !== 'string' || !input.sql.trim()) {
            throw new StudioError('query-invalid', 'sql is required', 400);
          }
          if (typeof input.endpoint !== 'string' || !input.endpoint.trim()) {
            throw new StudioError('connection-invalid', 'endpoint is required', 400);
          }
          const conn = {
            id: 'ephemeral',
            kind,
            url: input.endpoint.trim().replace(/\/+$/, ''),
            database: input.database || 'iot',
            username: input.username || 'root',
            superTable: '',
          };
          const secret = {
            password: process.env.TSDB_PASSWORD || '',
            token: process.env.TSDB_TOKEN || '',
          };
          const cleanSql = validateReadOnlySql(input.sql, conn);
          data = await executeQuery(conn, secret, cleanSql, { maxRows: 200 });
        } else if (action === 'eval_thing_model_jsonata') {
          const expr = typeof input.jsonata_expr === 'string' ? input.jsonata_expr.trim() : '';
          if (!expr) {
            throw new StudioError('thing-source-script', 'jsonata_expr 不能为空。', 400);
          }
          const evaluated = await evaluateJsonata(expr, input.sample_payload ?? {});
          data = { result: evaluated };
        } else if (action === 'list_saved_connections') {
          const store = getStore(dataDir);
          const list = await store.read((state) => state.connections);
          data = { connections: list, store_file: 'iot-studio/store.sqlite' };
        } else if (action === 'save_connection') {
          const store = getStore(dataDir);
          const connRecord = {
            id: makeId('conn'),
            name: String(input.name || 'default-tsdb'),
            kind,
            url: String(input.endpoint || ''),
            database: String(input.database || 'iot'),
            username: String(input.username || 'root'),
            updatedAt: new Date().toISOString(),
          };
          await store.mutate((draft) => {
            draft.connections.push(connRecord);
          });
          data = { saved: connRecord, store_file: 'iot-studio/store.sqlite' };
        } else {
          throw new StudioError('invalid-input', `Unsupported action: ${action}`, 400);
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
