/**
 * Microsoft SQL Server driver over `mssql`. Loaded lazily.
 * @module ssp-multi-rdbms-explorer/drivers/sqlserver
 */

import { optionalImport } from './index.js';
import { quoteIdent, quoteQualified } from '../sql.js';
import { normalizeRows, toCount } from '../values.js';

const QUOTE_STYLE = 'bracket';

const CHAR_TYPES = new Set(['char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary']);
const NUMERIC_TYPES = new Set(['decimal', 'numeric']);

/**
 * Open a SQL Server driver.
 * @param {object} connection - normalized connection descriptor.
 * @returns {Promise<object>} driver handle.
 */
export async function open(connection) {
  const sql = await optionalImport('mssql', 'SQL Server');
  const pool = new sql.ConnectionPool(buildConfig(connection));
  const q = (name) => quoteIdent(QUOTE_STYLE, name);
  const qt = (schema, table) => quoteQualified(QUOTE_STYLE, schema, table);

  /** @param {string} text @param {(request: any) => void} [bind] */
  async function query(text, bind) {
    const request = pool.request();
    if (bind) bind(request);
    return request.query(text);
  }

  async function countRows(schema, table) {
    const result = await query(`SELECT COUNT_BIG(*) AS c FROM ${qt(schema, table)}`);
    return toCount(result.recordset?.[0]?.c);
  }

  async function foreignKeys(schema, table) {
    const result = await query(
      `SELECT fk.name AS name, fkc.constraint_column_id AS position,
              pc.name AS column_name, rs.name AS ref_schema, rt.name AS ref_table, rc.name AS ref_column,
              fk.update_referential_action_desc AS on_update,
              fk.delete_referential_action_desc AS on_delete
         FROM sys.foreign_keys fk
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.tables t ON t.object_id = fk.parent_object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
         JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE s.name = @schema AND t.name = @table
        ORDER BY fk.name, fkc.constraint_column_id`,
      (request) => request.input('schema', sql.NVarChar, schema).input('table', sql.NVarChar, table),
    );
    /** @type {Map<string, any>} */
    const grouped = new Map();
    for (const row of result.recordset ?? []) {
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
    dialect: 'sqlserver',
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
      return `OFFSET 0 ROWS FETCH NEXT ${Math.max(1, Math.floor(limit))} ROWS ONLY`;
    },

    sampleSql(selectSql, limit, alias) {
      if (!(limit > 0)) return `(${selectSql}) AS ${alias}`;
      return `(SELECT TOP (${Math.max(1, Math.floor(limit))}) * FROM (${selectSql}) AS ssp_inner) AS ${alias}`;
    },

    async connect() {
      await pool.connect();
    },

    async close() {
      await pool.close();
    },

    async ping() {
      await query('SELECT 1 AS ok');
    },

    async defaultSchema() {
      return 'dbo';
    },

    async listSchemas() {
      const result = await query(
        `SELECT name FROM sys.schemas
          WHERE name NOT IN ('sys','guest','INFORMATION_SCHEMA','db_owner','db_accessadmin','db_securityadmin',
                             'db_ddladmin','db_backupoperator','db_datareader','db_datawriter',
                             'db_denydatareader','db_denydatawriter')
          ORDER BY name`,
      );
      return (result.recordset ?? []).map((row) => ({ name: row.name }));
    },

    async listTables(args = {}) {
      const schema = String(args.schema || 'dbo');
      const pattern = args.pattern || '%';
      const includeViews = args.includeViews !== false;
      const result = await query(
        `SELECT s.name AS [schema], t.name AS [name], 'table' AS [type],
                (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0,1)) AS estimated_rows,
                (SELECT SUM(a.total_pages) * 8192
                   FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id
                  WHERE p.object_id = t.object_id AND p.index_id IN (0,1)) AS size_bytes,
                (SELECT SUM(a.data_pages) * 8192
                   FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id
                  WHERE p.object_id = t.object_id AND p.index_id IN (0,1)) AS data_bytes,
                CAST(ep.value AS nvarchar(4000)) AS comment,
                (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = t.object_id) AS column_count
           FROM sys.tables t
           JOIN sys.schemas s ON s.schema_id = t.schema_id
           LEFT JOIN sys.extended_properties ep ON ep.major_id = t.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
          WHERE s.name = @schema AND t.name LIKE @pattern
          UNION ALL
         SELECT s.name AS [schema], v.name AS [name], 'view' AS [type],
                NULL AS estimated_rows, NULL AS size_bytes, NULL AS data_bytes,
                CAST(ep.value AS nvarchar(4000)) AS comment,
                (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = v.object_id) AS column_count
           FROM sys.views v
           JOIN sys.schemas s ON s.schema_id = v.schema_id
           LEFT JOIN sys.extended_properties ep ON ep.major_id = v.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
          WHERE s.name = @schema AND v.name LIKE @pattern AND @includeViews = 1
          ORDER BY [name]`,
        (request) =>
          request
            .input('schema', sql.NVarChar, schema)
            .input('pattern', sql.NVarChar, pattern)
            .input('includeViews', sql.Bit, includeViews ? 1 : 0),
      );
      const tables = (result.recordset ?? []).map((row) => ({
        schema: row.schema,
        name: row.name,
        type: row.type,
        rowCount: null,
        estimatedRows: row.estimated_rows === null ? null : toCount(row.estimated_rows),
        rowCountExact: false,
        sizeBytes: row.size_bytes === null ? null : toCount(row.size_bytes),
        dataBytes: row.data_bytes === null ? null : toCount(row.data_bytes),
        indexBytes: row.size_bytes !== null && row.data_bytes !== null ? Math.max(0, toCount(row.size_bytes) - toCount(row.data_bytes)) : null,
        sizeSource: 'sqlserver-allocation-units',
        columnCount: toCount(row.column_count),
        engine: 'sqlserver',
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
      const schema = String(args.schema || 'dbo');
      const table = String(args.table);
      const result = await query(
        `SELECT c.name AS name, ty.name AS type_name, c.max_length AS max_length,
                c.precision AS precision, c.scale AS scale, c.is_nullable AS is_nullable,
                c.is_identity AS is_identity, dc.definition AS default_value,
                CAST(ep.value AS nvarchar(4000)) AS comment, c.column_id AS position
           FROM sys.columns c
           JOIN sys.objects o ON o.object_id = c.object_id
           JOIN sys.schemas s ON s.schema_id = o.schema_id
           JOIN sys.types ty ON ty.user_type_id = c.user_type_id
           LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
           LEFT JOIN sys.extended_properties ep ON ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
          WHERE s.name = @schema AND o.name = @table
          ORDER BY c.column_id`,
        (request) => request.input('schema', sql.NVarChar, schema).input('table', sql.NVarChar, table),
      );
      const columns = (result.recordset ?? []).map((row) => ({
        name: row.name,
        type: displayType(row.type_name, row.max_length, row.precision, row.scale),
        nullable: Boolean(row.is_nullable),
        default: row.default_value,
        position: toCount(row.position),
        primaryKey: false,
        unique: false,
        foreignKey: false,
        identity: Boolean(row.is_identity),
        comment: row.comment,
      }));

      const indexResult = await query(
        `SELECT i.name AS name, i.is_primary_key AS is_primary, i.is_unique AS is_unique, i.type_desc AS type_desc,
                (SELECT STRING_AGG(c.name, ',') WITHIN GROUP (ORDER BY ic.key_ordinal)
                   FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                  WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0) AS columns
           FROM sys.indexes i
           JOIN sys.objects o ON o.object_id = i.object_id
           JOIN sys.schemas s ON s.schema_id = o.schema_id
          WHERE s.name = @schema AND o.name = @table AND i.name IS NOT NULL
          ORDER BY i.name`,
        (request) => request.input('schema', sql.NVarChar, schema).input('table', sql.NVarChar, table),
      );
      const indexes = (indexResult.recordset ?? []).map((row) => ({
        name: row.name,
        unique: Boolean(row.is_unique),
        primary: Boolean(row.is_primary),
        columns: row.columns ? String(row.columns).split(',') : [],
        expressions: false,
        type: row.type_desc,
      }));

      const fks = await foreignKeys(schema, table);
      const primaryKey = indexes.find((index) => index.primary)?.columns ?? [];
      const uniqueColumns = new Set();
      for (const index of indexes) {
        if (index.unique && !index.primary && index.columns.length === 1) uniqueColumns.add(index.columns[0]);
      }
      const fkColumns = new Set(fks.flatMap((fk) => fk.columns));
      return {
        schema,
        name: table,
        comment: null,
        columns: columns.map((column) => ({
          ...column,
          primaryKey: primaryKey.includes(column.name),
          unique: uniqueColumns.has(column.name),
          foreignKey: fkColumns.has(column.name),
        })),
        primaryKey,
        indexes,
        foreignKeys: fks,
      };
    },

    async tableStats(args) {
      const schema = String(args.schema || 'dbo');
      const table = String(args.table);
      const result = await query(
        `SELECT (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0,1)) AS estimated_rows,
                (SELECT SUM(a.total_pages) * 8192
                   FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id
                  WHERE p.object_id = o.object_id AND p.index_id IN (0,1)) AS size_bytes,
                (SELECT SUM(a.data_pages) * 8192
                   FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id
                  WHERE p.object_id = o.object_id AND p.index_id IN (0,1)) AS data_bytes
           FROM sys.objects o
           JOIN sys.schemas s ON s.schema_id = o.schema_id
          WHERE s.name = @schema AND o.name = @table`,
        (request) => request.input('schema', sql.NVarChar, schema).input('table', sql.NVarChar, table),
      );
      const row = result.recordset?.[0];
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
        indexBytes: row?.size_bytes != null && row?.data_bytes != null ? Math.max(0, toCount(row.size_bytes) - toCount(row.data_bytes)) : null,
        sizeSource: row ? 'sqlserver-allocation-units' : null,
        engine: 'sqlserver',
      };
    },

    async fetchRows(args) {
      const schema = String(args.schema || 'dbo');
      const table = String(args.table);
      const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : null;
      const result = await query(limit ? `SELECT TOP (${limit}) * FROM ${qt(schema, table)}` : `SELECT * FROM ${qt(schema, table)}`);
      const recordset = result.recordset ?? [];
      return {
        columns: recordset.columns ? Object.keys(recordset.columns) : Object.keys(recordset[0] ?? {}),
        rows: normalizeRows(recordset),
      };
    },

    async run(sqlText, limit) {
      const n = Math.max(1, Math.floor(limit));
      const request = pool.request();
      try {
        const result = await request.batch(`SET ROWCOUNT ${n + 1}; ${sqlText}; SET ROWCOUNT 0;`);
        const recordset = result.recordset ?? [];
        return {
          columns: recordset.columns ? Object.keys(recordset.columns) : Object.keys(recordset[0] ?? {}),
          rows: normalizeRows(recordset.slice(0, n)),
          rowCount: Math.min(recordset.length, n),
          truncated: recordset.length > n,
          limit: n,
        };
      } finally {
        try {
          await pool.request().batch('SET ROWCOUNT 0;');
        } catch {
          /* the connection pool will recycle the session */
        }
      }
    },
  };

  return driver;
}

/** @param {object} connection */
function buildConfig(connection) {
  const ssl = connection.ssl;
  return {
    server: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.user,
    password: connection.password,
    options: {
      encrypt: Boolean(ssl),
      trustServerCertificate: Boolean(ssl && typeof ssl === 'object' && ssl.rejectUnauthorized === false),
      ...connection.options,
    },
    pool: { max: 4, min: 0, idleTimeoutMillis: 30000 },
    requestTimeout: Number(connection.options?.requestTimeout) || 60000,
  };
}

/** @param {string} type @param {number} maxLength @param {number} precision @param {number} scale */
function displayType(type, maxLength, precision, scale) {
  const name = String(type ?? '').toLowerCase();
  if (CHAR_TYPES.has(name)) {
    if (maxLength === -1) return `${type}(max)`;
    if (name.startsWith('n')) return `${type}(${Math.max(1, Math.floor(maxLength / 2))})`;
    return `${type}(${maxLength})`;
  }
  if (NUMERIC_TYPES.has(name)) return `${type}(${precision},${scale})`;
  return type;
}
