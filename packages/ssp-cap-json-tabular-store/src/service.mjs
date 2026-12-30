/**
 * SSP Service Adapter for ssp-cap-json-tabular-store
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTables, renderTable, runNoCodeDb } from './core/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('tabular_store_ingest', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const dbDir = path.join(dataDir, 'tables_db');
      if (!args || typeof args.source_path !== 'string') {
        throw new Error('Missing required string parameter: source_path');
      }
      const absSource = sandbox.resolve(args.source_path, { mustExist: true, allowRoot: true });
      if (fs.statSync(absSource).isDirectory() && !args.table) {
        return {
          ok: true,
          mode: 'directory_probe',
          directory: sandbox.toRelative(absSource),
          tables: fs.existsSync(dbDir) ? listTables(dbDir) : [],
        };
      }
      if (!args.table) {
        throw new Error('Missing required string parameter: table');
      }
      const res = runNoCodeDb({
        action: 'ingest',
        dataDir: dbDir,
        table: args.table,
        file: absSource,
        delimiter: args.delimiter,
        coerceTypes: args.coerce_types !== false,
        primaryKey: args.primary_key,
        overwrite: args.overwrite === true,
      }, { dataDir: dbDir });
      return res;
    }),

    mkTool('tabular_store_query', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const dbDir = path.join(dataDir, 'tables_db');
      const action = args?.action === 'aggregate' ? 'aggregate' : 'query';
      if (action === 'aggregate') {
        return runNoCodeDb({
          action: 'aggregate',
          dataDir: dbDir,
          table: args.table,
          where: args.where,
          groupBy: args.group_by,
          metrics: args.metrics,
          orderBy: args.order_by,
          limit: args.limit,
        }, { dataDir: dbDir });
      }
      return runNoCodeDb({
        action: 'query',
        dataDir: dbDir,
        table: args.table,
        select: args.select,
        where: args.where,
        orderBy: args.order_by,
        limit: args.limit,
        offset: args.offset,
      }, { dataDir: dbDir });
    }),

    mkTool('tabular_store_join_and_export', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const dbDir = path.join(dataDir, 'tables_db');
      const action = args?.action === 'join' ? 'join' : 'export';
      if (action === 'join') {
        const leftKey = args.left_on || (typeof args.on === 'string' ? args.on : args.on?.left);
        const rightKey = args.right_on || (typeof args.on === 'string' ? args.on : args.on?.right) || leftKey;
        return runNoCodeDb({
          action: 'join',
          dataDir: dbDir,
          leftTable: args.left_table,
          rightTable: args.right_table,
          leftKey,
          rightKey,
          how: args.how || 'inner',
        }, { dataDir: dbDir });
      }
      let absOut = null;
      if (args.out_path) {
        absOut = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
      }
      const reqFmt = String(args.format || 'csv').toLowerCase();
      if (reqFmt === 'markdown' || reqFmt === 'md') {
        const qRes = runNoCodeDb({
          action: 'query',
          dataDir: dbDir,
          table: args.table,
          select: args.select,
          where: args.where,
          limit: 10000,
        }, { dataDir: dbDir });
        const md = renderTable(qRes.rows, qRes.fields, { limit: qRes.rows.length || 1 });
        if (absOut) {
          fs.writeFileSync(absOut, md, 'utf8');
          return { action: 'export', format: 'markdown', rowCount: qRes.rows.length, outPath: sandbox.toRelative(absOut) };
        }
        return { action: 'export', format: 'markdown', rowCount: qRes.rows.length, content: md };
      }
      const res = runNoCodeDb({
        action: 'export',
        dataDir: dbDir,
        table: args.table,
        format: reqFmt,
        outFile: absOut,
        select: args.select,
        where: args.where,
      }, { dataDir: dbDir });
      if (absOut && res.outFile) res.outFile = sandbox.toRelative(absOut);
      return res;
    }),
  ];
}
