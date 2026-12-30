/**
 * 公开 API：plugin.mjs、CLI 和别的程序复用同一套实现。
 */

export {
  ACTIONS,
  AGGREGATES,
  DEFAULT_OPTIONS,
  JOIN_KINDS,
  LIMITATIONS,
  NoCodeDbError,
  OPS,
  TOOL_NAME,
  VERSION,
  aggregateAction,
  buildFields,
  coerceRows,
  describeError,
  exportAction,
  ingestAction,
  joinAction,
  normalizeOptions,
  queryAction,
  readSource,
  runNoCodeDb,
} from './nocode.mjs'

export { FIELD_TYPES, VALUE_TYPES, classifyValue, coerceForType, displayValue, isCalendarDate, isNumericType, isOrderedType, normalizeDate, profileColumn, summarizeFieldType } from './types.mjs'

export { parseCsv, toCsv } from './csv.mjs'

export { CATALOG_FILE, ROWS_DIR, STORE_VERSION, atomicWrite, listTables, readCatalog, readTable, resolveDataDir, rowsPath, tableBytes, validateTableName, writeCatalog, writeTable } from './store.mjs'

export { DEFAULT_LIMIT, MAX_LIMIT, filterRows, matchesCondition, normalizeOrderBy, normalizeQuery, normalizeWhere, parseLikePattern, projectRow, readLimit, readOffset, renderTable, runQuery, sortRows } from './query.mjs'

export { computeMetric, normalizeAggregate, runAggregate } from './aggregate.mjs'

export { normalizeJoin, runJoin } from './join.mjs'

export { EXPORT_FORMATS, exportRows } from './export.mjs'

export { padDisplay, renderAggregate, renderExport, renderIngest, renderJoin, renderJson, renderQuery, renderRows, renderText, thousands } from './format.mjs'
