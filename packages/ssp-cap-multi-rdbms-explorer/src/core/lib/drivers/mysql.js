/**
 * MySQL/MariaDB driver over `mysql2/promise`. Loaded lazily.
 * @module ssp-multi-rdbms-explorer/drivers/mysql
 */

import { optionalImport } from './index.js';
import { quoteIdent, quoteQualified } from '../sql.js';
import { normalizeRows, toCount } from '../values.js';

const QUOTE_STYLE = 'backtick';

/**
 * Open a MySQL driver.
 * @param {object} connection - normalized connection descriptor.
 * @returns {Promise<object>} driver handle.
 */
export async function open(connection) {
  const mysql = await optionalImport('mysql2/promise', 'MySQL');
  const client = await mysql.createConnection(buildConfig(connection));
  const q = (name) => quoteIdent(QUOTE_STYLE, name);
  const qt = (schema, table) => quoteQualified(QUOTE_STYLE, schema, table);

  async function query(text, params = []) {
    const [rows, fields] = await client.query(text, params);
    return { rows: Array.isArray(rows) ? rows : [], fields };
  }

  async function countRows(schema, table) {
    const result = await query(`SELECT COUNT(*) AS c FROM ${qt(schema, table)}`);
    return toCount(result.rows[0]?.c);
  }

  async function foreignKeys(schema, table) {
    const result = await query(
      `SELECT k.CONSTRAINT_NAME AS name,
              k.COLUMN_NAME AS column_name,
              k.ORDINAL_POSITION AS position,
              k.REFERENCED_TABLE_SCHEMA AS ref_schema,
              k.REFERENCED_TABLE_NAME AS ref_table,
              k.REFERENCED_COLUMN_NAME AS ref_column,
              rc.UPDATE_RULE AS on_update,
              rc.DELETE_RULE AS on_delete
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
           ON rc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [schema, table],
    );
    /** @type {Map<string, any>} */
    const grouped = new Map();
    for (const row of result.rows) {
      if (!grouped.has(row.name)) {
        grouped.set(row.name, {
          name: row.name,
          columns: [],
          refSchema: row.ref_schema,
          refTable: row.ref_table,
          refColumns: [],
          onUpdate: row.on_update,
          onDelete: row.on_delete,
        });
      }
      const entry = grouped.get(row.name);
      entry.columns.push(row.column_name);
      entry.refColumns.push(row.ref_column);
    }
    return [...grouped.values()];
  }

  const driver = {
    dialect: 'mysql',
    quoteStyle: QUOTE_STYLE,

    quote(name) {
      return q(name);
    },

    qtable(schema, table) {
      return qt(schema, table);
    },

    source(schema, table, sampleSize) {
      return sampleSize > 0
        ? this.sampleSql(`SELECT * FROM ${qt(schema, table)}`, sampleSize, 'ssp_src')
        : qt(schema, table);
    },

    limitClause(limit) {
      return `LIMIT ${Math.max(1, Math.floor(limit))}`;
    },

    sampleSql(sql, limit, alias) {
      const cap = limit > 0 ? ` LIMIT ${Math.max(1, Math.floor(limit))}` : '';
      return `(${sql}${cap}) AS ${alias}`;
    },

    async connect() {
      try {
        await query('SET SESSION TRANSACTION READ ONLY');
      } catch {
        /* older servers or restricted accounts may reject this; the SQL guard still applies */
      }
    },

    async close() {
      await client.end();
    },

    async ping() {
      await query('SELECT 1 AS ok');
    },

    async defaultSchema() {
      const result = await query('SELECT DATABASE() AS db');
      return result.rows[0]?.db || connection.database;
    },

    async listSchemas() {
      const result = await query(
        `SELECT SCHEMA_NAME AS name
           FROM information_schema.SCHEMATA
          WHERE SCHEMA_NAME NOT IN ('information_schema','mysql','performance_schema','sys')
          ORDER BY SCHEMA_NAME`,
      );
      return result.rows.map((row) => ({ name: row.name }));
    },

    async listTables(args = {}) {
      const schema = String(args.schema || connection.database || '');
      const pattern = args.pattern || '%';
      const includeViews = args.includeViews !== false;
      const result = await query(
        `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name,
                CASE WHEN TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS type,
                TABLE_ROWS AS estimated_rows,
                DATA_LENGTH AS data_bytes,
                INDEX_LENGTH AS index_bytes,
                DATA_LENGTH + INDEX_LENGTH AS size_bytes,
                ENGINE AS engine,
                TABLE_COMMENT AS comment,
                (SELECT COUNT(*) FROM information_schema.COLUMNS col
                  WHERE col.TABLE_SCHEMA = t.TABLE_SCHEMA AND col.TABLE_NAME = t.TABLE_NAME) AS column_count
           FROM information_schema.TABLES t
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE ?
            AND (TABLE_TYPE = 'BASE TABLE' OR (? AND TABLE_TYPE = 'VIEW'))
          ORDER BY TABLE_NAME`,
        [schema, pattern, includeViews],
      );
      const tables = result.rows.map((row) => ({
        schema: row.schema,
        name: row.name,
        type: row.type,
        rowCount: null,
        estimatedRows: row.estimated_rows === null ? null : toCount(row.estimated_rows),
        rowCountExact: false,
        sizeBytes: row.size_bytes === null ? null : toCount(row.size_bytes),
        dataBytes: row.data_bytes === null ? null : toCount(row.data_bytes),
        indexBytes: row.index_bytes === null ? null : toCount(row.index_bytes),
        sizeSource: 'mysql-information-schema',
        columnCount: toCount(row.column_count),
        engine: row.engine || 'mysql',
        comment: row.comment,
      }));
      if (args.includeCounts) {
        for (const table of tables) {
          if (table.type === 'view') continue;
          try {
            table.rowCount = await countRows(table.schema, table.name);
            table.rowCountExact = true;
          } catch {
            table.rowCount = null;
          }
        }
      }
      return tables;
    },

    async tableDetail(args) {
      const schema = String(args.schema || connection.database || '');
      const table = String(args.table);
      const columnsResult = await query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
                COLUMN_DEFAULT AS default_value, ORDINAL_POSITION AS position,
                COLUMN_KEY AS column_key, EXTRA AS extra, COLUMN_COMMENT AS comment
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
          ORDER BY ORDINAL_POSITION`,
        [schema, table],
      );
      let indexResult;
      try {
        indexResult = await query(
          `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS position,
                  COLUMN_NAME AS column_name, INDEX_TYPE AS index_type, EXPRESSION AS expression
             FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
            ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
          [schema, table],
        );
      } catch {
        // MySQL 8.0.13+ exposes EXPRESSION; older servers and MariaDB do not.
        indexResult = await query(
          `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS position,
                  COLUMN_NAME AS column_name, INDEX_TYPE AS index_type, NULL AS expression
             FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
            ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
          [schema, table],
        );
      }
      /** @type {Map<string, any>} */
      const grouped = new Map();
      for (const row of indexResult.rows) {
        if (!grouped.has(row.name)) {
          grouped.set(row.name, {
            name: row.name,
            unique: !row.non_unique,
            primary: row.name === 'PRIMARY',
            columns: [],
            expressions: false,
            type: row.index_type,
          });
        }
        const entry = grouped.get(row.name);
        if (row.column_name) entry.columns.push(row.column_name);
        else entry.expressions = true;
      }
      const fks = await foreignKeys(schema, table);
      const uniqueColumns = new Set();
      for (const index of grouped.values()) {
        if (index.unique && !index.primary && index.columns.length === 1) uniqueColumns.add(index.columns[0]);
      }
      const fkColumns = new Set(fks.flatMap((fk) => fk.columns));
      const columns = columnsResult.rows.map((row) => ({
        name: row.name,
        type: row.type,
        nullable: row.nullable === 'YES',
        default: row.default_value,
        position: toCount(row.position),
        primaryKey: row.column_key === 'PRI',
        unique: row.column_key === 'UNI' || uniqueColumns.has(row.name),
        foreignKey: fkColumns.has(row.name),
        identity: /auto_increment/i.test(String(row.extra ?? '')),
        comment: row.comment,
      }));
      return {
        schema,
        name: table,
        comment: null,
        columns,
        primaryKey: columns.filter((column) => column.primaryKey).map((column) => column.name),
        indexes: [...grouped.values()],
        foreignKeys: fks,
      };
    },

    async tableStats(args) {
      const schema = String(args.schema || connection.database || '');
      const table = String(args.table);
      const result = await query(
        `SELECT TABLE_ROWS AS estimated_rows, DATA_LENGTH AS data_bytes, INDEX_LENGTH AS index_bytes,
                DATA_LENGTH + INDEX_LENGTH AS size_bytes, ENGINE AS engine, TABLE_COMMENT AS comment
           FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [schema, table],
      );
      const row = result.rows[0];
      let rowCount = null;
      let rowCountExact = false;
      try {
        rowCount = await countRows(schema, table);
        rowCountExact = true;
      } catch {
        rowCount = row?.estimated_rows === null || row?.estimated_rows === undefined ? null : toCount(row.estimated_rows);
      }
      return {
        rowCount,
        estimatedRows: row?.estimated_rows === null || row?.estimated_rows === undefined ? null : toCount(row.estimated_rows),
        rowCountExact,
        sizeBytes: row?.size_bytes === null || row?.size_bytes === undefined ? null : toCount(row.size_bytes),
        dataBytes: row?.data_bytes === null || row?.data_bytes === undefined ? null : toCount(row.data_bytes),
        indexBytes: row?.index_bytes === null || row?.index_bytes === undefined ? null : toCount(row.index_bytes),
        sizeSource: row ? 'mysql-information-schema' : null,
        engine: row?.engine || 'mysql',
      };
    },

    async fetchRows(args) {
      const schema = String(args.schema || connection.database || '');
      const table = String(args.table);
      const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : null;
      const result = limit
        ? await query(`SELECT * FROM ${qt(schema, table)} LIMIT ?`, [limit])
        : await query(`SELECT * FROM ${qt(schema, table)}`);
      return {
        columns: result.fields.map((field) => field.name),
        rows: normalizeRows(result.rows),
      };
    },

    async run(sql, limit) {
      const n = Math.max(1, Math.floor(limit));
      const result = await query(`SELECT * FROM (${sql}) AS ssp_query LIMIT ?`, [n + 1]);
      return {
        columns: result.fields.map((field) => field.name),
        rows: normalizeRows(result.rows.slice(0, n)),
        rowCount: Math.min(result.rows.length, n),
        truncated: result.rows.length > n,
        limit: n,
      };
    },
  };

  return driver;
}

/** @param {object} connection */
function buildConfig(connection) {
  return {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    password: connection.password,
    database: connection.database,
    ssl: connection.ssl ? (typeof connection.ssl === 'object' ? connection.ssl : { rejectUnauthorized: false }) : undefined,
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
    dateStrings: false,
    ...connection.options,
  };
}
