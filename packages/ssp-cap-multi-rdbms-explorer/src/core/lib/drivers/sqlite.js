/**
 * SQLite driver over Node's built-in `node:sqlite` (no native dependency).
 *
 * Opens the database read-only, reports exact row counts, and uses SQLite's
 * `dbstat` virtual table for per-table and per-index byte sizes when the build
 * provides it.
 * @module ssp-multi-rdbms-explorer/drivers/sqlite
 */

import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { quoteIdent, quoteQualified } from '../sql.js';
import { normalizeRows, toCount } from '../values.js';

const QUOTE_STYLE = 'double';

/**
 * Open one SQLite connection and return a driver handle.
 * @param {object} connection - normalized connection descriptor.
 * @param {{cwd?: string, readOnly?: boolean}} options - open options.
 * @returns {object} driver handle.
 */
export function open(connection, options = {}) {
  let path = String(connection.path ?? '');
  if (path !== ':memory:' && !path.startsWith('file:') && !isAbsolute(path)) {
    path = resolve(options.cwd ?? process.cwd(), path);
  }
  if (path !== ':memory:' && !path.startsWith('file:') && !existsSync(path)) {
    throw new Error(`SQLite database file not found: ${path}`);
  }

  let db;
  try {
    db = new DatabaseSync(path, { readOnly: options.readOnly !== false && path !== ':memory:' });
  } catch (error) {
    throw new Error(`cannot open SQLite database ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    db.exec('PRAGMA busy_timeout = 3000');
  } catch {
    /* not fatal on restricted builds */
  }

  const q = (name) => quoteIdent(QUOTE_STYLE, name);
  const qt = (schema, table) => quoteQualified(QUOTE_STYLE, schema || 'main', table);

  /** @type {Map<string, number> | null | undefined} */
  let dbstatCache;
  /** @param {boolean} [refresh] - recompute after the connection saw data? */
  function dbstat(refresh = false) {
    if (dbstatCache === undefined || refresh) {
      try {
        const rows = db.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name').all();
        dbstatCache = new Map(rows.map((row) => [String(row.name), toCount(row.bytes)]));
      } catch {
        dbstatCache = null;
      }
    }
    return dbstatCache;
  }

  /** @param {string} schema @param {string} table */
  function indexRows(schema, table) {
    try {
      return db.prepare(`PRAGMA ${q(schema)}.index_list(${q(table)})`).all().map((row) => ({
        name: String(row.name),
        unique: Boolean(row.unique),
        origin: String(row.origin ?? 'c'),
        partial: Boolean(row.partial),
      }));
    } catch {
      return [];
    }
  }

  /** @param {string} schema @param {string} indexName */
  function indexColumns(schema, indexName) {
    try {
      return db.prepare(`PRAGMA ${q(schema)}.index_info(${q(indexName)})`).all().map((row) => ({
        position: toCount(row.seq),
        name: row.name === null ? null : String(row.name),
      }));
    } catch {
      return [];
    }
  }

  /** @param {string} schema @param {string} table */
  function sizeFor(schema, table, indexes) {
    const stats = dbstat();
    if (!stats) return { sizeBytes: null, dataBytes: null, indexBytes: null, sizeSource: 'unavailable' };
    if (schema !== 'main') return { sizeBytes: null, dataBytes: null, indexBytes: null, sizeSource: 'unavailable' };
    const dataBytes = stats.get(table) ?? 0;
    let indexBytes = 0;
    for (const index of indexes) indexBytes += stats.get(index.name) ?? 0;
    return {
      sizeBytes: dataBytes + indexBytes,
      dataBytes,
      indexBytes,
      sizeSource: 'sqlite-dbstat',
    };
  }

  /** @param {string} schema @param {string} table */
  function tableInfo(schema, table) {
    try {
      return db
        .prepare(`PRAGMA ${q(schema)}.table_xinfo(${q(table)})`)
        .all()
        .map((row) => ({
          position: toCount(row.cid) + 1,
          name: String(row.name),
          type: row.type ? String(row.type) : '',
          nullable: !row.notnull,
          default: row.dflt_value === null || row.dflt_value === undefined ? null : String(row.dflt_value),
          primaryKeyPosition: toCount(row.pk),
          hidden: toCount(row.hidden),
        }));
    } catch {
      return [];
    }
  }

  /** @param {string} schema @param {string} table */
  function foreignKeys(schema, table) {
    let rows;
    try {
      rows = db.prepare(`PRAGMA ${q(schema)}.foreign_key_list(${q(table)})`).all();
    } catch {
      return [];
    }
    /** @type {Map<number, any>} */
    const grouped = new Map();
    for (const row of rows) {
      const id = toCount(row.id);
      if (!grouped.has(id)) {
        grouped.set(id, {
          id,
          name: `fk_${table}_${id}`,
          refTable: String(row.table),
          columns: [],
          refColumns: [],
          onUpdate: row.on_update ? String(row.on_update) : undefined,
          onDelete: row.on_delete ? String(row.on_delete) : undefined,
        });
      }
      const entry = grouped.get(id);
      entry.columns.push({ position: toCount(row.seq), column: String(row.from) });
      entry.refColumns.push({ position: toCount(row.seq), column: row.to === null ? null : String(row.to) });
    }
    if (grouped.size === 0) return [];
    return [...grouped.values()].map((entry) => {
      const refInfo = tableInfo(schema, entry.refTable);
      const pk = refInfo.filter((column) => column.primaryKeyPosition > 0).sort((a, b) => a.primaryKeyPosition - b.primaryKeyPosition);
      const ordered = [...entry.columns].sort((a, b) => a.position - b.position);
      const refOrdered = [...entry.refColumns].sort((a, b) => a.position - b.position);
      return {
        name: entry.name,
        columns: ordered.map((item) => item.column),
        refSchema: schema,
        refTable: entry.refTable,
        refColumns: refOrdered.map((item, index) => item.column ?? pk[index]?.name ?? `rowid_${index + 1}`),
        onUpdate: entry.onUpdate,
        onDelete: entry.onDelete,
      };
    });
  }

  const driver = {
    dialect: 'sqlite',
    quoteStyle: QUOTE_STYLE,

    /** @param {string} name */
    quote(name) {
      return q(name);
    },

    /** @param {string} schema @param {string} table */
    qtable(schema, table) {
      return qt(schema, table);
    },

    /**
     * Table expression for analysis, optionally capped to a sample.
     * @param {string} schema - schema name.
     * @param {string} table - table name.
     * @param {number} sampleSize - 0 means the whole table.
     * @returns {string} FROM-clause expression.
     */
    source(schema, table, sampleSize) {
      if (sampleSize > 0) {
        return `(SELECT * FROM ${qt(schema, table)} LIMIT ${Math.max(1, Math.floor(sampleSize))}) AS ssp_src`;
      }
      return qt(schema, table);
    },

    /** @param {number} limit */
    limitClause(limit) {
      return `LIMIT ${Math.max(1, Math.floor(limit))}`;
    },

    /**
     * Wrap a full SELECT with a SQLite LIMIT while preserving an alias.
     * @param {string} sql - complete SELECT statement.
     * @param {number} limit - row cap (0 means no cap).
     * @param {string} alias - derived-table alias.
     */
    sampleSql(sql, limit, alias) {
      const cap = limit > 0 ? ` LIMIT ${Math.max(1, Math.floor(limit))}` : '';
      return `(${sql}${cap}) AS ${alias}`;
    },

    /** @param {object} connection */
    async defaultSchema() {
      return 'main';
    },

    async ping() {
      db.prepare('SELECT 1 AS ok').get();
    },

    async connect() {
      return undefined;
    },

    async close() {
      db.close();
    },

    async listSchemas() {
      return db
        .prepare('PRAGMA database_list')
        .all()
        .map((row) => ({ name: String(row.name), path: row.file ? String(row.file) : undefined }))
        .filter((row) => row.name !== 'temp');
    },

    /**
     * List tables and views in one schema.
     * @param {{schema?: string, pattern?: string, includeViews?: boolean, includeCounts?: boolean}} args
     */
    async listTables(args = {}) {
      const schema = String(args.schema || 'main');
      const includeViews = args.includeViews !== false;
      const clauses = [`type IN (${includeViews ? "'table','view'" : "'table'"})`, "name NOT LIKE 'sqlite_%'"];
      const params = [];
      if (args.pattern) {
        clauses.push('name LIKE ?');
        params.push(args.pattern);
      }
      const sql = `SELECT name, type, sql FROM ${q(schema)}.sqlite_master WHERE ${clauses.join(' AND ')} ORDER BY name`;
      let rows;
      try {
        rows = db.prepare(sql).all(...params);
      } catch (error) {
        throw new Error(`SQLite schema ${JSON.stringify(schema)} is not available: ${error instanceof Error ? error.message : String(error)}`);
      }

      return rows.map((row) => {
        const name = String(row.name);
        const type = row.type === 'view' ? 'view' : 'table';
        const indexes = indexRows(schema, name);
        const size = sizeFor(schema, name, indexes);
        let rowCount = null;
        let estimated = false;
        if (type === 'table' && args.includeCounts !== false) {
          try {
            rowCount = toCount(db.prepare(`SELECT COUNT(*) AS c FROM ${qt(schema, name)}`).get().c);
          } catch {
            rowCount = null;
            estimated = true;
          }
        }
        const columns = tableInfo(schema, name).filter((column) => column.hidden !== 1);
        return {
          schema,
          name,
          type,
          rowCount,
          estimatedRows: estimated ? null : rowCount,
          rowCountExact: !estimated,
          ...size,
          columnCount: columns.length,
          engine: 'sqlite',
          comment: null,
        };
      });
    },

    /**
     * Full structure for one table or view.
     * @param {{schema?: string, table: string}} args
     */
    async tableDetail(args) {
      const schema = String(args.schema || 'main');
      const table = String(args.table);
      const columns = tableInfo(schema, table);
      const indexes = indexRows(schema, table);
      const detailedIndexes = indexes.map((index) => {
        const parts = indexColumns(schema, index.name);
        return {
          name: index.name,
          unique: index.unique,
          primary: index.origin === 'pk',
          origin: index.origin,
          columns: parts.map((part) => part.name).filter(Boolean),
          expressions: parts.some((part) => !part.name),
        };
      });
      const fks = foreignKeys(schema, table);
      const uniqueSingleColumns = new Set();
      for (const index of detailedIndexes) {
        if (index.unique && !index.primary && index.columns.length === 1) uniqueSingleColumns.add(index.columns[0]);
      }
      const pkColumns = columns
        .filter((column) => column.primaryKeyPosition > 0)
        .sort((a, b) => a.primaryKeyPosition - b.primaryKeyPosition)
        .map((column) => column.name);
      const fkColumns = new Set(fks.flatMap((fk) => fk.columns));

      return {
        schema,
        name: table,
        columns: columns
          .filter((column) => column.hidden !== 1)
          .map((column) => ({
            name: column.name,
            type: column.type || 'ANY',
            nullable: column.primaryKeyPosition > 0 ? false : column.nullable,
            default: column.default,
            position: column.position,
            primaryKey: column.primaryKeyPosition > 0,
            unique: uniqueSingleColumns.has(column.name),
            foreignKey: fkColumns.has(column.name),
            comment: null,
          })),
        primaryKey: pkColumns,
        indexes: detailedIndexes,
        foreignKeys: fks,
      };
    },

    /**
     * Row count and storage size.
     * @param {{schema?: string, table: string}} args
     */
    async tableStats(args) {
      const schema = String(args.schema || 'main');
      const table = String(args.table);
      const indexes = indexRows(schema, table);
      const size = sizeFor(schema, table, indexes);
      let rowCount = null;
      try {
        rowCount = toCount(db.prepare(`SELECT COUNT(*) AS c FROM ${qt(schema, table)}`).get().c);
      } catch {
        /* views or virtual tables can fail; the caller still gets size */
      }
      return {
        rowCount,
        estimatedRows: rowCount,
        rowCountExact: rowCount !== null,
        ...size,
        engine: 'sqlite',
      };
    },

    /**
     * Read rows for profiling or sampling.
     * @param {{schema?: string, table: string, limit?: number}} args
     */
    async fetchRows(args) {
      const schema = String(args.schema || 'main');
      const table = String(args.table);
      const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : null;
      const sql = `SELECT * FROM ${qt(schema, table)}${limit ? ` LIMIT ${limit}` : ''}`;
      const statement = db.prepare(sql);
      const columns = (statement.columns?.() ?? []).map((column) => column.name);
      const rows = statement.all();
      return { columns, rows: normalizeRows(rows) };
    },

    /**
     * Execute one guarded read-only statement under a hard row cap.
     * @param {string} sql - validated SELECT/WITH statement.
     * @param {number} limit - maximum returned rows.
     */
    async run(sql, limit) {
      const n = Math.max(1, Math.floor(limit));
      const wrapped = `SELECT * FROM (${sql}) AS ssp_query LIMIT ${n + 1}`;
      const statement = db.prepare(wrapped);
      const columns = (statement.columns?.() ?? []).map((column) => column.name);
      const rows = statement.all();
      return {
        columns,
        rows: rows.slice(0, n).map((row) => normalizeRows([row])[0]),
        rowCount: Math.min(rows.length, n),
        truncated: rows.length > n,
        limit: n,
      };
    },
  };

  return driver;
}
