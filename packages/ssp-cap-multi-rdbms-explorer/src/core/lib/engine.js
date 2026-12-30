/**
 * Database exploration engine: overview, schema, profiling, relationship
 * inference, and guarded read-only queries. This module has no SSP dependency
 * and can be used standalone (see scripts/smoke.mjs).
 * @module ssp-multi-rdbms-explorer/engine
 */

import { describeConnection, normalizeConfig, resolveConnection, sanitizeError } from './config.js';
import { openDriver } from './drivers/index.js';
import { assertReadOnlySql, quoteIdent, quoteQualified } from './sql.js';
import { formatBytes, formatCount, profileColumn, round } from './stats.js';
import { normalizeValue, toCount, toNumber, typeFamily, valueKey } from './values.js';

/**
 * Create an explorer bound to one normalized plugin configuration.
 * @param {object} rawConfig - plugin config.
 * @returns {object} explorer API.
 */
export function createExplorer(rawConfig = {}) {
  const settings = normalizeConfig(rawConfig);

  /**
   * Resolve, open, run, and always close one connection.
   * @template T
   * @param {{connection?: string, url?: string}} args - tool arguments.
   * @param {string} cwd - caller workspace, used to resolve relative SQLite paths.
   * @param {(driver: object, connection: object) => Promise<T>} run - work to perform.
   * @returns {Promise<T>} work result.
   */
  async function withConnection(args, cwd, run) {
    const connection = resolveConnection(settings, args);
    let driver;
    try {
      driver = await openDriver(connection, { cwd, readOnly: settings.readOnly });
      await driver.connect();
      return await run(driver, connection);
    } catch (error) {
      throw new Error(sanitizeError(error, connection));
    } finally {
      try {
        await driver?.close();
      } catch {
        /* closing must never mask the real result */
      }
    }
  }

  /**
   * Resolve the effective schema and table set for a call.
   * @param {object} driver - open driver.
   * @param {object} connection - active connection.
   * @param {object} args - tool arguments.
   * @returns {Promise<{schema: string, schemas: object[], tables: object[], truncated: boolean, warnings: string[]}>}
   */
  async function resolveTableSet(driver, connection, args, includeCounts = false) {
    const includeViews = args.includeViews === true;
    const pattern = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : undefined;
    const named = Array.isArray(args.tables) ? args.tables.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()) : [];

    const requestedSchema = typeof args.schema === 'string' && args.schema.trim() ? args.schema.trim() : undefined;
    const schema = requestedSchema && requestedSchema !== '*' ? requestedSchema : connection.schema || (await driver.defaultSchema(connection));
    const warnings = [];
    /** @type {object[]} */
    let tables = [];
    let truncated = false;

    if (requestedSchema === '*') {
      const schemas = await driver.listSchemas();
      const schemaNames = schemas.map((entry) => entry.name).filter((name) => !isSystemSchema(name));
      for (const name of schemaNames) {
        const listed = await driver.listTables({ schema: name, pattern, includeViews, includeCounts });
        tables.push(...listed.filter((entry) => includeViews || entry.type !== 'view'));
      }
      if (tables.length > settings.maxTables) {
        tables = tables.slice(0, settings.maxTables);
        truncated = true;
      }
      return {
        schema: '*',
        schemas: schemas.filter((entry) => schemaNames.includes(entry.name)),
        tables,
        truncated,
        warnings,
      };
    }

    if (named.length > 0) {
      tables = named.slice(0, settings.maxTables).map((name) => ({ schema, name, type: 'table' }));
      if (named.length > settings.maxTables) truncated = true;
    } else {
      const listed = await driver.listTables({ schema, pattern, includeViews, includeCounts });
      tables = listed.filter((entry) => includeViews || entry.type !== 'view');
      if (tables.length > settings.maxTables) {
        tables = tables.slice(0, settings.maxTables);
        truncated = true;
      }
    }

    if (tables.length === 0) warnings.push(`no tables matched in schema ${JSON.stringify(schema)}`);
    return { schema, schemas: [{ name: schema }], tables, truncated, warnings };
  }

  return {
    settings,

    /** Redacted configured connection list, optionally testing connectivity. */
    async connections(args = {}, cwd = process.cwd()) {
      const test = args.test === true;
      const entries = [];
      const names = Object.keys(settings.connections);
      if (names.length === 0) {
        return {
          connections: [],
          default: null,
          note: 'No named connections are configured. Pass a `url` argument to any db_* tool instead.',
        };
      }
      for (const name of names) {
        const connection = resolveConnection(settings, { connection: name });
        const entry = { ...describeConnection(connection), default: name === settings.defaultConnection };
        if (test) {
          let driver;
          try {
            driver = await openDriver(connection, { cwd, readOnly: settings.readOnly });
            await driver.connect();
            await driver.ping();
            entry.status = 'ok';
          } catch (error) {
            entry.status = 'error';
            entry.error = sanitizeError(error, connection);
          } finally {
            try {
              await driver?.close();
            } catch {
              /* ignore */
            }
          }
        }
        entries.push(entry);
      }
      if (args.url) {
        const adhoc = resolveConnection(settings, { url: args.url });
        entries.push({ ...describeConnection(adhoc), default: false, status: test ? 'untested' : undefined });
      }
      return { connections: entries, default: settings.defaultConnection ?? null };
    },

    /** Table inventory with row counts and storage sizes. */
    async overview(args = {}, cwd = process.cwd()) {
      return withConnection(args, cwd, async (driver, connection) => {
        const exact = args.exactCounts === true;
        const set = await resolveTableSet(
          driver,
          connection,
          { ...args, includeViews: args.includeViews !== false },
          exact || connection.driver === 'sqlite',
        );
        const warnings = [...set.warnings];

        const tables = [];
        for (const table of set.tables) {
          let entry = {
            schema: table.schema ?? set.schema,
            name: table.name,
            type: table.type ?? 'table',
            rowCount: table.rowCount ?? table.estimatedRows ?? null,
            rowCountExact: Boolean(table.rowCountExact),
            estimatedRows: table.estimatedRows ?? null,
            sizeBytes: table.sizeBytes ?? null,
            dataBytes: table.dataBytes ?? null,
            indexBytes: table.indexBytes ?? null,
            sizeSource: table.sizeSource ?? null,
            columnCount: table.columnCount ?? null,
            engine: table.engine ?? connection.driver,
            comment: table.comment ?? null,
          };

          if (entry.type === 'table' && (exact || connection.driver === 'sqlite' || entry.rowCount === null)) {
            try {
              const stats = await driver.tableStats({ schema: entry.schema, table: entry.name });
              entry = {
                ...entry,
                rowCount: stats.rowCount ?? entry.rowCount,
                rowCountExact: stats.rowCountExact ?? true,
                estimatedRows: stats.estimatedRows ?? entry.estimatedRows,
                sizeBytes: stats.sizeBytes ?? entry.sizeBytes,
                dataBytes: stats.dataBytes ?? entry.dataBytes,
                indexBytes: stats.indexBytes ?? entry.indexBytes,
                sizeSource: stats.sizeSource ?? entry.sizeSource,
              };
            } catch (error) {
              warnings.push(`${entry.schema}.${entry.name}: exact count failed (${sanitizeError(error, connection)})`);
            }
          }
          tables.push(entry);
        }

        const totals = {
          tables: tables.filter((entry) => entry.type !== 'view').length,
          views: tables.filter((entry) => entry.type === 'view').length,
          rowCount: sumKnown(tables.map((entry) => entry.rowCount)),
          sizeBytes: sumKnown(tables.map((entry) => entry.sizeBytes)),
          exactRowCounts: tables.every((entry) => entry.rowCountExact || entry.rowCount === null),
        };

        return {
          connection: describeConnection(connection),
          schema: set.schema,
          schemas: set.schemas,
          tables,
          totals,
          truncated: set.truncated,
          warnings,
          notes: [
            totals.exactRowCounts ? 'Row counts are exact.' : 'Some row counts are estimates from database statistics; set exactCounts to force COUNT(*).',
            'Sizes are allocation/storage estimates from the database catalog.',
          ],
        };
      });
    },

    /** Columns, primary/unique keys, indexes, and declared foreign keys. */
    async schema(args = {}, cwd = process.cwd()) {
      return withConnection(args, cwd, async (driver, connection) => {
        const set = await resolveTableSet(driver, connection, { ...args, includeViews: args.includeViews !== false });
        const tables = [];
        const warnings = [...set.warnings];
        for (const table of set.tables) {
          try {
            const detail = await driver.tableDetail({ schema: table.schema ?? set.schema, table: table.name, includeIndexes: args.includeIndexes !== false });
            tables.push({ ...detail, type: table.type ?? 'table', comment: table.comment ?? detail.comment ?? null });
          } catch (error) {
            warnings.push(`${table.schema ?? set.schema}.${table.name}: ${sanitizeError(error, connection)}`);
          }
        }
        return {
          connection: describeConnection(connection),
          schema: set.schema,
          tables,
          truncated: set.truncated,
          warnings,
        };
      });
    },

    /** Row counts, sizes, and per-column value distributions. */
    async profile(args = {}, cwd = process.cwd()) {
      return withConnection(args, cwd, async (driver, connection) => {
        const set = await resolveTableSet(driver, connection, { ...args, includeViews: args.includeViews === true });
        const warnings = [...set.warnings];
        const tables = [];

        for (const table of set.tables) {
          const schema = table.schema ?? set.schema;
          let stats;
          try {
            stats = await driver.tableStats({ schema, table: table.name });
          } catch (error) {
            warnings.push(`${schema}.${table.name}: table statistics failed (${sanitizeError(error, connection)})`);
            stats = { rowCount: null, sizeBytes: null };
          }

          let detail;
          try {
            detail = await driver.tableDetail({ schema, table: table.name });
          } catch (error) {
            warnings.push(`${schema}.${table.name}: schema lookup failed (${sanitizeError(error, connection)})`);
            continue;
          }

          const requestedSample = Number(args.sampleSize);
          if (Number.isFinite(requestedSample) && requestedSample < 0) throw new Error('sampleSize must be a non-negative integer');
          let scanLimit = null;
          let reason = 'full-scan';
          if (Number.isFinite(requestedSample) && requestedSample > 0) {
            scanLimit = Math.min(Math.floor(requestedSample), 200000);
            reason = 'requested-sample';
          } else if (stats.rowCount === null || stats.rowCount === undefined) {
            scanLimit = settings.autoSampleRows;
            reason = 'unknown-row-count';
          } else if (stats.rowCount > settings.profileRows) {
            scanLimit = settings.autoSampleRows;
            reason = 'large-table';
          }

          let fetched;
          try {
            fetched = await driver.fetchRows({ schema, table: table.name, limit: scanLimit });
          } catch (error) {
            warnings.push(`${schema}.${table.name}: row read failed (${sanitizeError(error, connection)})`);
            continue;
          }

          const rows = fetched.rows ?? [];
          const rowCount = stats.rowCount ?? null;
          const sampled = scanLimit !== null && (rowCount === null ? rows.length >= scanLimit : rows.length < rowCount);
          const columns = detail.columns.slice(0, settings.maxColumnsPerTable);
          const columnNames = new Set(columns.map((column) => column.name));
          const sample = args.includeSamples === true
            ? rows.slice(0, Math.max(1, Number(args.sampleRows) || settings.sampleRows)).map((row) => pickValues(row, columnNames))
            : undefined;

          const profileColumns = columns.map((column) => {
            const family = typeFamily(column.type);
            const values = rows.map((row) => row[column.name]);
            const profile = profileColumn(values, {
              type: column.type,
              family,
              topN: Number(args.topValues) || settings.topValues,
              histogramBuckets: family === 'number' ? 8 : 0,
            });
            return {
              name: column.name,
              type: column.type,
              family,
              nullable: column.nullable,
              default: column.default ?? null,
              primaryKey: column.primaryKey === true,
              unique: column.unique === true,
              foreignKey: column.foreignKey === true,
              comment: column.comment ?? null,
              ...profile,
            };
          });

          if (detail.columns.length > columns.length) {
            warnings.push(`${schema}.${table.name}: ${detail.columns.length - columns.length} columns omitted by maxColumnsPerTable`);
          }

          tables.push({
            schema,
            name: table.name,
            type: table.type ?? 'table',
            rowCount,
            rowCountExact: stats.rowCountExact ?? rowCount !== null,
            scannedRows: rows.length,
            sampled,
            sampleReason: sampled ? reason : 'full-scan',
            sizeBytes: stats.sizeBytes ?? null,
            dataBytes: stats.dataBytes ?? null,
            indexBytes: stats.indexBytes ?? null,
            sizeSource: stats.sizeSource ?? null,
            columnCount: detail.columns.length,
            columns: profileColumns,
            ...(sample ? { sample } : {}),
          });
        }

        return {
          connection: describeConnection(connection),
          schema: set.schema,
          scannedRows: tables.reduce((sum, table) => sum + (table.scannedRows ?? 0), 0),
          tables,
          truncated: set.truncated,
          warnings,
          notes: [
            'Distributions are computed from the rows actually read (see scannedRows/sampled per table).',
            'distinct counts are exact for scanned rows; on sampled tables they are lower-bound estimates.',
            'Rows scanned per table are capped by profileRows (auto-scan) or sampleSize.',
          ],
        };
      });
    },

    /** Declared and inferred table relationships, plus a Mermaid ER diagram. */
    async relationships(args = {}, cwd = process.cwd()) {
      return withConnection(args, cwd, async (driver, connection) => {
        const set = await resolveTableSet(driver, connection, { ...args, includeViews: false });
        const warnings = [...set.warnings];
        const minConfidence = Number.isFinite(Number(args.minConfidence)) ? clamp(Number(args.minConfidence), 0, 1) : settings.minConfidence;
        const overlapRows = Number.isFinite(Number(args.overlapSample)) ? Math.max(0, Math.floor(Number(args.overlapSample))) : settings.overlapRows;
        const maxPairs = Number.isFinite(Number(args.maxPairs)) ? Math.max(1, Math.floor(Number(args.maxPairs))) : settings.relationshipPairs;

        /** @type {Map<string, object>} */
        const details = new Map();
        const detailFor = async (schema, table) => {
          const key = `${schema}.${table}`;
          if (!details.has(key)) details.set(key, await driver.tableDetail({ schema, table }));
          return details.get(key);
        };

        const selected = [];
        for (const table of set.tables) {
          const schema = table.schema ?? set.schema;
          try {
            const detail = await detailFor(schema, table.name);
            selected.push({ schema, name: table.name, detail });
          } catch (error) {
            warnings.push(`${schema}.${table.name}: ${sanitizeError(error, connection)}`);
          }
        }

        /** @type {object[]} */
        const declared = [];
        /** @type {object[]} */
        const inferred = [];
        const declaredKeys = new Set();
        const evaluated = new Set();

        for (const entry of selected) {
          for (const fk of entry.detail.foreignKeys ?? []) {
            const refSchema = fk.refSchema || entry.schema;
            const key = `${entry.schema}.${entry.name}.${fk.columns.join(',')}->${refSchema}.${fk.refTable}.${fk.refColumns.join(',')}`;
            if (declaredKeys.has(key)) continue;
            declaredKeys.add(key);
            let refDetail = null;
            try {
              refDetail = await detailFor(refSchema, fk.refTable);
            } catch {
              /* a foreign key may point outside the selected schemas */
            }
            const childUnique = isUniqueSet(entry.detail, fk.columns);
            const record = {
              type: 'declared',
              name: fk.name ?? key,
              from: {
                schema: entry.schema,
                table: entry.name,
                columns: fk.columns,
                columnTypes: fk.columns.map((column) => columnType(entry.detail, column)),
              },
              to: {
                schema: refSchema,
                table: fk.refTable,
                columns: fk.refColumns,
                columnTypes: fk.refColumns.map((column) => columnType(refDetail, column)),
              },
              cardinality: childUnique ? '1:1' : 'N:1',
              confidence: 1,
              evidence: ['declared foreign key'],
              onDelete: fk.onDelete,
              onUpdate: fk.onUpdate,
            };
            if (!refDetail) {
              warnings.push(`declared foreign key ${record.name} points at ${refSchema}.${fk.refTable}, outside the inspected table set`);
            } else if (fk.columns.length === 1 && fk.refColumns.length === 1) {
              const stats = await overlap(driver, {
                left: { schema: entry.schema, table: entry.name, column: fk.columns[0] },
                right: { schema: refSchema, table: fk.refTable, column: fk.refColumns[0] },
                limit: overlapRows,
              }).catch((error) => {
                warnings.push(`overlap check failed for ${record.name}: ${sanitizeError(error, connection)}`);
                return null;
              });
              if (stats) {
                record.stats = stats;
                record.orphanRate = stats.childRows > 0 ? round(1 - stats.matchedRows / stats.childRows, 4) : null;
              }
            } else {
              warnings.push(`declared foreign key ${record.name} is composite; only columns are reported`);
            }
            declared.push(record);
          }
        }

        /** @type {object[]} */
        const candidates = [];
        for (const left of selected) {
          for (const column of left.detail.columns) {
            const family = typeFamily(column.type);
            if (family === 'binary' || family === 'other') continue;
            for (const right of selected) {
              for (const key of keyColumns(right.detail)) {
                if (left.schema === right.schema && left.name === right.name && column.name === key.column) continue;
                const rightFamily = typeFamily(columnType(right.detail, key.column));
                if (family !== rightFamily) continue;
                const declaredPair = declaredKeys.has(
                  `${left.schema}.${left.name}.${column.name}->${right.schema}.${right.name}.${key.column}`,
                );
                if (declaredPair) continue;
                const evidence = nameEvidence(left.name, column.name, right.name, key.column, key.kind);
                if (!args.deep && evidence.score === 0) continue;
                const pairKey = `${left.schema}.${left.name}.${column.name}->${right.schema}.${right.name}.${key.column}`;
                if (evaluated.has(pairKey)) continue;
                evaluated.add(pairKey);
                candidates.push({
                  left: { schema: left.schema, table: left.name, column: column.name, type: column.type, detail: left.detail },
                  right: { schema: right.schema, table: right.name, column: key.column, type: columnType(right.detail, key.column), kind: key.kind, detail: right.detail },
                  nameScore: evidence.score,
                  evidence: evidence.reasons,
                  key: pairKey,
                });
              }
            }
          }
        }

        candidates.sort((a, b) => b.nameScore - a.nameScore || a.key.localeCompare(b.key));
        const selectedPairs = candidates.slice(0, maxPairs);
        if (candidates.length > maxPairs) {
          warnings.push(`${candidates.length - maxPairs} heuristic candidate pairs were not evaluated (maxPairs=${maxPairs}); raise maxPairs or narrow tables`);
        }

        for (const pair of selectedPairs) {
          const leftUnique = isUniqueSet(pair.left.detail, [pair.left.column]);
          let stats = null;
          try {
            stats = await overlap(driver, {
              left: { schema: pair.left.schema, table: pair.left.table, column: pair.left.column },
              right: { schema: pair.right.schema, table: pair.right.table, column: pair.right.column },
              limit: overlapRows,
            });
          } catch (error) {
            warnings.push(`overlap check failed for ${pair.key}: ${sanitizeError(error, connection)}`);
          }
          if (!stats) continue;
          const childDistinctCoverage = stats.childDistinct > 0 ? stats.matchedDistinct / stats.childDistinct : 0;
          const parentCoverage = stats.parentDistinct > 0 ? stats.matchedDistinct / stats.parentDistinct : 0;
          const score = round(clamp(pair.nameScore + 0.1 + 0.3 * childDistinctCoverage + 0.1 * parentCoverage, 0, 1), 2);
          if (score < minConfidence) continue;
          inferred.push({
            type: 'inferred',
            from: {
              schema: pair.left.schema,
              table: pair.left.table,
              columns: [pair.left.column],
              columnTypes: [pair.left.type],
            },
            to: {
              schema: pair.right.schema,
              table: pair.right.table,
              columns: [pair.right.column],
              columnTypes: [pair.right.type],
              keyKind: pair.right.kind,
            },
            cardinality: leftUnique ? '1:1' : 'N:1',
            score,
            confidence: score >= 0.8 ? 'high' : score >= 0.6 ? 'medium' : 'low',
            nameScore: pair.nameScore,
            evidence: [...pair.evidence, 'value overlap'],
            stats: { ...stats, childDistinctCoverage: round(childDistinctCoverage, 4), parentCoverage: round(parentCoverage, 4) },
            orphanRate: stats.childRows > 0 ? round(1 - stats.matchedRows / stats.childRows, 4) : null,
          });
        }

        inferred.sort((a, b) => b.score - a.score || a.from.table.localeCompare(b.from.table));

        const mermaid = args.includeMermaid === false
          ? undefined
          : buildMermaid(selected, [...declared, ...inferred.filter((entry) => entry.score >= minConfidence)]);

        return {
          connection: describeConnection(connection),
          schema: set.schema,
          declared,
          inferred,
          mermaid,
          stats: {
            tables: selected.length,
            declared: declared.length,
            inferred: inferred.length,
            pairsEvaluated: selectedPairs.length,
            pairsSkipped: Math.max(0, candidates.length - selectedPairs.length),
            minConfidence,
            overlapRows,
          },
          truncated: set.truncated,
          warnings,
          notes: [
            'Declared relationships come from database foreign-key catalogs and have confidence 1.',
            'Inferred relationships combine name evidence, type compatibility, and sampled value overlap; verify before relying on them.',
            'Overlap statistics are computed over at most `overlapRows` rows per side, so parent coverage is approximate on large tables.',
          ],
        };
      });
    },

    /** Execute one guarded read-only query. */
    async query(args = {}, cwd = process.cwd()) {
      if (!settings.allowQuery) throw new Error('db_query is disabled by the plugin configuration (allowQuery: false)');
      const sql = assertReadOnlySql(args.sql);
      if (args.limit !== undefined && (!Number.isFinite(Number(args.limit)) || Number(args.limit) < 1)) {
        throw new Error('limit must be a positive integer');
      }
      const limit = args.limit !== undefined ? Math.min(Math.floor(Number(args.limit)), settings.maxRows) : settings.maxRows;
      const started = Date.now();
      return withConnection(args, cwd, async (driver, connection) => {
        const result = await driver.run(sql, limit);
        return {
          connection: describeConnection(connection),
          sql,
          columns: result.columns,
          rows: result.rows,
          rowCount: result.rowCount,
          truncated: result.truncated,
          limit,
          elapsedMs: Date.now() - started,
        };
      });
    },
  };
}

/**
 * Measure value overlap between a child column and a parent key.
 * @param {object} driver - open driver.
 * @param {{left: object, right: object, limit: number}} args - pair and row cap.
 * @returns {Promise<object>} overlap statistics.
 */
export async function overlap(driver, { left, right, limit }) {
  const q = (name) => quoteIdent(driver.quoteStyle, name);
  const qt = (schema, table) => quoteQualified(driver.quoteStyle, schema, table);
  const leftSelect = `SELECT ${q(left.column)} AS v FROM ${qt(left.schema, left.table)} WHERE ${q(left.column)} IS NOT NULL`;
  const rightSelect = `SELECT ${q(right.column)} AS v FROM ${qt(right.schema, right.table)} WHERE ${q(right.column)} IS NOT NULL`;
  const rightDistinctSelect = `SELECT DISTINCT ${q(right.column)} AS v FROM ${qt(right.schema, right.table)} WHERE ${q(right.column)} IS NOT NULL`;
  const leftSource = driver.sampleSql(leftSelect, limit, 'ssp_l');
  const rightDistinct = driver.sampleSql(rightDistinctSelect, limit, 'ssp_r');
  const parentSource = driver.sampleSql(rightSelect, limit, 'ssp_rp');
  const sql = `
    SELECT
      COUNT(*) AS child_rows,
      COUNT(DISTINCT ssp_l.v) AS child_distinct,
      COUNT(DISTINCT CASE WHEN ssp_r.v IS NOT NULL THEN ssp_l.v END) AS matched_distinct,
      SUM(CASE WHEN ssp_r.v IS NOT NULL THEN 1 ELSE 0 END) AS matched_rows,
      (SELECT COUNT(DISTINCT ssp_rp.v) FROM ${parentSource}) AS parent_distinct
    FROM ${leftSource}
    LEFT JOIN ${rightDistinct} ON ssp_l.v = ssp_r.v`;
  const result = await driver.run(sql, 1);
  const row = result.rows[0] ?? {};
  const childRows = toCount(row.child_rows);
  const childDistinct = toCount(row.child_distinct);
  const matchedRows = toCount(row.matched_rows);
  const matchedDistinct = toCount(row.matched_distinct);
  const parentDistinct = toCount(row.parent_distinct);
  return {
    childRows,
    childDistinct,
    matchedRows,
    matchedDistinct,
    parentDistinct,
    childCoverage: childRows > 0 ? round(matchedRows / childRows, 4) : null,
    childDistinctCoverage: childDistinct > 0 ? round(matchedDistinct / childDistinct, 4) : null,
    parentCoverage: parentDistinct > 0 ? round(matchedDistinct / parentDistinct, 4) : null,
    sampled: limit > 0,
  };
}

/**
 * Single-column primary/unique keys usable as a relationship target.
 * @param {object} detail - table detail.
 * @returns {{column: string, kind: 'primary'|'unique'}[]} key columns.
 */
export function keyColumns(detail) {
  /** @type {Map<string, 'primary'|'unique'>} */
  const keys = new Map();
  if (detail.primaryKey.length === 1) keys.set(detail.primaryKey[0], 'primary');
  for (const index of detail.indexes ?? []) {
    if (!index.unique || index.primary || index.columns.length !== 1) continue;
    if (!keys.has(index.columns[0])) keys.set(index.columns[0], 'unique');
  }
  for (const column of detail.columns ?? []) {
    if (column.unique && !keys.has(column.name)) keys.set(column.name, 'unique');
  }
  return [...keys.entries()].map(([column, kind]) => ({ column, kind }));
}

/**
 * Whether a column set is the table's primary key or an exact unique index.
 * @param {object} detail - table detail.
 * @param {string[]} columns - child columns.
 * @returns {boolean} true for one row per key.
 */
export function isUniqueSet(detail, columns) {
  if (!detail || !Array.isArray(columns) || columns.length === 0) return false;
  const wanted = [...columns].sort().join(',');
  if (detail.primaryKey?.length === columns.length && [...detail.primaryKey].sort().join(',') === wanted) return true;
  return (detail.indexes ?? []).some(
    (index) => index.unique && index.columns.length === columns.length && [...index.columns].sort().join(',') === wanted,
  );
}

/**
 * Score naming evidence for `leftTable.leftColumn -> rightTable.rightColumn`.
 * @param {string} leftTable - child table.
 * @param {string} leftColumn - child column.
 * @param {string} rightTable - parent table.
 * @param {string} rightColumn - parent key column.
 * @param {'primary'|'unique'} keyKind - target key kind.
 * @returns {{score: number, reasons: string[]}} evidence.
 */
export function nameEvidence(leftTable, leftColumn, rightTable, rightColumn, keyKind = 'primary') {
  const reasons = [];
  const left = normalizeName(leftColumn);
  const right = normalizeName(rightColumn);
  const leftTableName = normalizeName(leftTable);
  const rightTableName = normalizeName(rightTable);
  const leftSingular = singularize(leftTableName);
  const rightSingular = singularize(rightTableName);
  const generic = new Set(['id', 'rowid', 'uuid', 'guid', 'code', 'key', 'no', 'number', 'ref', 'name', 'email']);
  let score = 0;

  if (left === right && !generic.has(left)) {
    score = Math.max(score, 0.3);
    reasons.push('same column name');
  }

  const parts = left.split('_').filter(Boolean);
  if (parts.length >= 2) {
    const prefix = parts.slice(0, -1).join('_');
    const suffix = parts[parts.length - 1];
    const prefixSingular = singularize(prefix);
    if (prefixSingular === rightSingular || prefixSingular === rightTableName || prefix === rightTableName) {
      if (suffix === 'id' || suffix === 'key' || suffix === 'code' || suffix === 'no' || suffix === 'uuid' || suffix === 'ref') {
        score = Math.max(score, 0.5);
        reasons.push(`column prefix ${JSON.stringify(prefix)} names ${keyKind} table ${rightTable}`);
      } else if (suffix === right) {
        score = Math.max(score, 0.5);
        reasons.push(`column ${JSON.stringify(leftColumn)} names ${rightTable}.${rightColumn}`);
      } else {
        score = Math.max(score, 0.35);
        reasons.push(`column prefix ${JSON.stringify(prefix)} names table ${rightTable}`);
      }
    }
    if (left === `${rightTableName}_${right}` || left === `${rightSingular}_${right}`) {
      score = Math.max(score, 0.5);
      reasons.push('table-qualified column name');
    }
  }

  return { score, reasons };
}

/** @param {string} name */
export function normalizeName(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** @param {string} name */
export function singularize(name) {
  const value = normalizeName(name);
  if (value.length <= 2) return value;
  if (value.endsWith('ies')) return `${value.slice(0, -3)}y`;
  if (value.endsWith('ves')) return `${value.slice(0, -3)}f`;
  if (/(ss|us|is|status|analysis|address|process|class)$/.test(value)) return value;
  if (value.endsWith('sses')) return value.slice(0, -2);
  if (value.endsWith('s')) return value.slice(0, -1);
  return value;
}

/**
 * Build a Mermaid ER diagram from selected tables and relationships.
 * @param {object[]} selected - `{schema,name,detail}` entries.
 * @param {object[]} relationships - declared + inferred entries.
 * @returns {string} Mermaid source.
 */
export function buildMermaid(selected, relationships) {
  const entityNames = new Map();
  const used = new Set();
  const lines = ['erDiagram'];
  for (const entry of selected.slice(0, 60)) {
    let entity = normalizeName(entry.name).replace(/_/g, '_').toUpperCase() || 'TABLE';
    if (!/^[A-Z]/.test(entity)) entity = `T_${entity}`;
    let candidate = entity;
    let suffix = 2;
    while (used.has(candidate)) candidate = `${entity}_${suffix++}`;
    used.add(candidate);
    entityNames.set(`${entry.schema}.${entry.name}`, candidate);
    const columns = entry.detail.columns.slice(0, 40);
    lines.push(`  ${candidate} {`);
    for (const column of columns) {
      const type = mermaidType(column.type);
      const name = normalizeName(column.name) || 'column';
      let marker = '';
      if (entry.detail.primaryKey.includes(column.name)) marker = ' PK';
      else if (column.foreignKey) marker = ' FK';
      lines.push(`    ${type} ${name}${marker}`);
    }
    if (entry.detail.columns.length > columns.length) lines.push('    %% columns truncated');
    lines.push('  }');
  }

  const seen = new Set();
  for (const relationship of relationships) {
    const fromKey = `${relationship.from.schema}.${relationship.from.table}`;
    const toKey = `${relationship.to.schema}.${relationship.to.table}`;
    const child = entityNames.get(fromKey);
    const parent = entityNames.get(toKey);
    if (!child || !parent) continue;
    const label = relationship.from.columns.join('_') || 'ref';
    const lineKey = `${parent}->${child}:${label}`;
    if (seen.has(lineKey)) continue;
    seen.add(lineKey);
    const connection = relationship.cardinality === '1:1' ? '||--||' : '||--o{';
    lines.push(`  ${parent} ${connection} ${child} : "${label}"`);
  }
  return lines.join('\n');
}

/** @param {string} type */
function mermaidType(type) {
  const family = typeFamily(type);
  switch (family) {
    case 'number':
      return 'number';
    case 'date':
      return 'date';
    case 'boolean':
      return 'boolean';
    case 'binary':
      return 'blob';
    case 'string':
      return 'string';
    default:
      return 'string';
  }
}

/** @param {object} detail @param {string} column */
function columnType(detail, column) {
  return detail?.columns?.find((entry) => entry.name === column)?.type ?? 'any';
}

/** @param {Record<string, unknown>} row @param {Set<string>} names */
function pickValues(row, names) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (names.has(key)) out[key] = normalizeValue(value);
  }
  return out;
}

/** @param {(number|null|undefined)[]} values */
function sumKnown(values) {
  let total = 0;
  for (const value of values) {
    const numeric = toNumber(value);
    if (numeric !== null) total += numeric;
  }
  return total;
}

/** @param {string} name */
function isSystemSchema(name) {
  const lower = String(name).toLowerCase();
  return [
    'information_schema',
    'pg_catalog',
    'pg_toast',
    'mysql',
    'performance_schema',
    'sys',
    'guest',
    'system',
    'sysaux',
    'outln',
    'dbsnmp',
  ].some((entry) => lower === entry || lower.startsWith('pg_temp_') || lower.startsWith('pg_toast_temp_'));
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export { formatBytes, formatCount, profileColumn, round, valueKey };
