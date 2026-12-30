/**
 * 本地表库本体：ingest / query / aggregate / join / export 五个动作。
 *
 * **不写 SQL**：查询是结构化 JSON（`{select, where:{field:{op,value}}, orderBy, limit}`），
 * 所以不需要（也不会有）SQL 解析器——不支持的 op 一律 `unsupported_op`，绝不静默降级。
 *
 * **不装 sqlite**：数据是 JSONL + 一份 catalog.json（字段类型 / 主键 / 索引元数据），
 * 全部原子写；查询只读，不改任何文件。
 *
 * **不动源文件**：ingest 只读源 CSV/JSON，写到调用方指定的 dataDir。
 */

import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'

import { AGGREGATES, normalizeAggregate, runAggregate } from './aggregate.mjs'
import { parseCsv } from './csv.mjs'
import { EXPORT_FORMATS, exportRows } from './export.mjs'
import { JOIN_KINDS, normalizeJoin, runJoin } from './join.mjs'
import { OPS, filterRows, normalizeQuery, runQuery, renderTable } from './query.mjs'
import { listTables, readTable, resolveDataDir, validateTableName, writeTable } from './store.mjs'
import { classifyValue, coerceForType, displayValue, isNumericType, profileColumn } from './types.mjs'

/** 包版本（报告里带出来，便于对齐 issue）。 */
export const VERSION = '0.1.0'

/** 工具名（包名 / patch id / 命名清单 / 这里四处同名）。 */
export const TOOL_NAME = 'json_tabular_store'

/** 五个动作。 */
export const ACTIONS = Object.freeze(['ingest', 'query', 'aggregate', 'join', 'export'])

/** 已知局限（每次结果都带上，不写在脚注里）。 */
export const LIMITATIONS = Object.freeze([
  '不解析 SQL：查询是结构化 JSON；不支持的 op 报 unsupported_op，不支持的模式（如 like 里的中间 %）报 unsupported_pattern——绝不静默忽略条件。',
  '不装 sqlite / 任何数据库依赖：数据是 JSONL + catalog.json，适合几千到几十万行的本地表格；上百万行请换真正的数据库。',
  '类型推断保守：前导零（007）、千分位（1,234）、超安全整数、多小数点、不存在的日期一律按 string 存；mixed 列不参与比较，只计数到 skippedRows。',
  '比较语义：字符串 = 精确匹配（like 默认不区分大小写）；mixed 与空值永远不匹配并计入 skippedRows；排序时空值永远排最后。',
  '聚合口径：avg / sum 的分母是「非空样本数」并返回 n；n = 0 时 value 是 null（不是 0）；字符串 sum/avg 直接拒绝。',
  'join 只支持 inner 与 left；两表 key 类型不同时按文本比较并报 typeMismatch，一对多会输出多行。',
  'CSV 只做 RFC 4180 的表格部分：不认多行表头 / 合并单元格 / Excel 公式；编码一律按 UTF-8 读（不猜 GBK）。',
  '不替你选存储位置：dataDir 必须由调用方指定，本包严格写入租户沙箱目录，不动源文件。',
])

/** 默认选项。 */
export const DEFAULT_OPTIONS = Object.freeze({
  dataDir: '',
  delimiter: ',',
  coerceTypes: true,
  defaultLimit: 100,
  maxLimit: 10000,
  likeCaseSensitive: false,
})

/** 导出内容的最大字节数（超过就要求落盘，避免把会话打爆）。 */
export const MAX_INLINE_EXPORT_BYTES = 200_000

/** 输入/参数/存储错误（与「查询结果为空」这种正常结论区分：这类才抛）。 */
export class NoCodeDbError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string}} [init] 附加提示
   */
  constructor(code, message, init = {}) {
    super(message)
    this.name = 'NoCodeDbError'
    this.code = code
    this.hint = init.hint
  }
}

/**
 * 把任意异常整理成给人看的结构（CLI 与工具共用）。
 * @param {unknown} error 任意异常
 * @returns {{code:string,message:string,hint?:string}} 结构化错误
 */
export function describeError(error) {
  if (error instanceof NoCodeDbError) return { code: error.code, message: error.message, hint: error.hint }
  if (error && typeof error === 'object' && typeof error.code === 'string') {
    return { code: error.code, message: error instanceof Error ? error.message : String(error), hint: error.hint }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 规整选项。
 * @param {object} [raw] 原始选项
 * @returns {object} 规整后的选项
 */
export function normalizeOptions(raw = {}) {
  const options = {
    dataDir: String(raw.dataDir ?? DEFAULT_OPTIONS.dataDir),
    delimiter: String(raw.delimiter ?? DEFAULT_OPTIONS.delimiter),
    coerceTypes: raw.coerceTypes !== false,
    defaultLimit: Number(raw.defaultLimit ?? DEFAULT_OPTIONS.defaultLimit),
    maxLimit: Number(raw.maxLimit ?? DEFAULT_OPTIONS.maxLimit),
    likeCaseSensitive: raw.likeCaseSensitive === true,
  }
  if (!Number.isFinite(options.defaultLimit) || options.defaultLimit < 0) options.defaultLimit = DEFAULT_OPTIONS.defaultLimit
  if (!Number.isFinite(options.maxLimit) || options.maxLimit <= 0) options.maxLimit = DEFAULT_OPTIONS.maxLimit
  return options
}

/**
 * 取第一个有值的参数。
 * @param {object} raw 参数
 * @param {string[]} names 候选
 * @returns {unknown} 值
 */
function pick(raw, names) {
  for (const name of names) {
    if (raw && raw[name] !== undefined && raw[name] !== null) return raw[name]
  }
  return undefined
}

/**
 * 读输入数据源（rows / csv / json 文本 / 文件）。
 * @param {object} args 参数
 * @param {object} options 选项
 * @returns {{objects:Array<object>, columns:string[], format:string, label:string, warnings:string[]}} 数据源
 */
export function readSource(args = {}, options = {}) {
  if (Array.isArray(args.rows)) {
    const columns = collectColumns(args.rows)
    return { objects: args.rows.map((row) => ({ ...row })), columns, format: 'rows', label: '(内联行)', warnings: [] }
  }
  if (typeof args.csv === 'string' || typeof args.text === 'string') {
    const text = typeof args.csv === 'string' ? args.csv : args.text
    const parsed = parseCsv(text, { delimiter: options.delimiter })
    return {
      objects: toObjects(parsed),
      columns: parsed.columns,
      format: 'csv',
      label: '(内联 CSV)',
      warnings: parsed.warnings,
    }
  }
  if (typeof args.json === 'string') {
    return { objects: parseJsonText(args.json), columns: [], format: 'json', label: '(内联 JSON)', warnings: [], inferColumns: true }
  }
  const file = pick(args, ['file', 'path'])
  if (file !== undefined) {
    const path = String(file)
    if (!existsSync(path)) {
      throw new NoCodeDbError('file_not_found', `读不到数据文件 ${path}`, { hint: '确认路径存在；相对路径按当前工作目录解析' })
    }
    const text = readFileSync(path, 'utf8')
    const extension = extname(path).toLowerCase()
    if (extension === '.jsonl' || extension === '.ndjson') {
      const objects = parseJsonLines(text)
      return { objects, columns: collectColumns(objects), format: 'jsonl', label: path, warnings: [] }
    }
    if (extension === '.json') {
      const objects = parseJsonText(text)
      return { objects, columns: collectColumns(objects), format: 'json', label: path, warnings: [] }
    }
    const parsed = parseCsv(text, { delimiter: options.delimiter })
    return { objects: toObjects(parsed), columns: parsed.columns, format: 'csv', label: path, warnings: parsed.warnings }
  }
  throw new NoCodeDbError('missing_input', 'ingest 需要 rows（对象数组）、csv（CSV 文本）、json（JSON 文本）或 file（CSV/JSON 路径）', {
    hint: '例如 { action: "ingest", name: "people", file: "/tmp/people.csv", dataDir: "/tmp/tables" }',
  })
}

/**
 * 解析 JSON 文本（数组，或 `{rows: [...]}`）。
 * @param {string} text 文本
 * @returns {Array<object>} 行
 */
function parseJsonText(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new NoCodeDbError('invalid_json', `JSON 解析失败：${error?.message ?? error}`)
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rows) ? parsed.rows : null
  if (!list) throw new NoCodeDbError('invalid_json', 'JSON 顶层必须是对象数组，或 { "rows": [...] }')
  return list.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? item : { value: item }))
}

/**
 * 解析 JSONL。
 * @param {string} text 文本
 * @returns {Array<object>} 行
 */
function parseJsonLines(text) {
  const rows = []
  String(text).split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    try {
      const item = JSON.parse(trimmed)
      rows.push(item && typeof item === 'object' && !Array.isArray(item) ? item : { value: item })
    } catch (error) {
      throw new NoCodeDbError('invalid_jsonl', `JSONL 第 ${index + 1} 行不是合法 JSON：${error?.message ?? error}`)
    }
  })
  return rows
}

/**
 * CSV 解析结果转成对象数组。
 * @param {{columns:string[], records:string[][]}} parsed 解析结果
 * @returns {Array<object>} 行
 */
function toObjects(parsed) {
  return parsed.records.map((cells) => {
    const row = {}
    parsed.columns.forEach((column, index) => {
      row[column] = cells[index] ?? ''
    })
    return row
  })
}

/**
 * 收集列名（按首次出现顺序）。
 * @param {Array<object>} rows 行
 * @returns {string[]} 列名
 */
function collectColumns(rows) {
  const seen = new Set()
  for (const row of rows) {
    for (const key of Object.keys(row ?? {})) seen.add(key)
  }
  return [...seen]
}

/**
 * 由行数组推断字段（类型 + 空值数 + 去重数）。
 * @param {string[]} columns 列名
 * @param {Array<object>} rows 行
 * @returns {Array<object>} 字段
 */
export function buildFields(columns, rows) {
  return columns.map((name) => {
    const values = rows.map((row) => row?.[name] ?? null)
    const profile = profileColumn(values)
    const distinct = new Set(values.filter((value) => classifyValue(value) !== 'empty').map((value) => displayValue(value))).size
    return {
      name,
      type: profile.type,
      typeLabel: profile.typeLabel,
      emptyCount: profile.emptyCount,
      distinct,
      distribution: profile.distribution,
    }
  })
}

/**
 * 按推断类型把值落成原生类型（mixed / string / date 保持原样）。
 * @param {Array<object>} rows 行
 * @param {Array<object>} fields 字段
 * @returns {Array<object>} 规整后的行
 */
export function coerceRows(rows, fields) {
  const typeByName = new Map(fields.map((field) => [field.name, field.type]))
  return rows.map((row) => {
    const out = {}
    for (const [key, value] of Object.entries(row ?? {})) {
      const type = typeByName.get(key) ?? 'string'
      if (typeof value === 'string' && value.trim() === '') {
        out[key] = null
        continue
      }
      if (type === 'integer' || type === 'number') {
        const number = Number(value)
        out[key] = Number.isFinite(number) ? number : value
        continue
      }
      if (type === 'boolean') {
        const text = String(value).trim().toLowerCase()
        out[key] = text === 'true' ? true : text === 'false' ? false : value
        continue
      }
      out[key] = value
    }
    return out
  })
}

/**
 * 动作：ingest —— CSV/JSON → 表（写调用方指定的目录）。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} ingest 报告
 */
export function ingestAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions({ ...rawOptions, ...(args.dataDir ? { dataDir: args.dataDir } : {}), ...(args.delimiter ? { delimiter: args.delimiter } : {}), ...(args.coerceTypes === false ? { coerceTypes: false } : {}) })
  const dataDir = resolveDataDir(args.dataDir ?? options.dataDir)
  const name = validateTableName(args.table ?? args.name)
  const overwrite = args.overwrite === true
  if (!overwrite && listTables(dataDir).some((table) => table.name === name)) {
    throw new NoCodeDbError('table_exists', `表 ${JSON.stringify(name)} 已存在（数据目录 ${dataDir}）`, {
      hint: '换个 name，或传 overwrite: true 覆盖（覆盖会原子替换数据文件与清单）',
    })
  }

  const source = readSource(args, options)
  const columns = source.columns.length > 0 ? source.columns : collectColumns(source.objects)
  if (columns.length === 0) throw new NoCodeDbError('empty_dataset', '输入里没有任何列，无法建表')
  const rawObjects = source.objects.map((row) => {
    const out = {}
    for (const column of columns) out[column] = row?.[column] ?? null
    return out
  })
  const fields = buildFields(columns, rawObjects)
  const rows = options.coerceTypes ? coerceRows(rawObjects, fields) : rawObjects.map((row) => ({ ...row }))

  const primaryKey = args.primaryKey === undefined || args.primaryKey === null ? null : String(args.primaryKey)
  if (primaryKey !== null && !columns.includes(primaryKey)) {
    throw new NoCodeDbError('unknown_field', `primaryKey ${JSON.stringify(primaryKey)} 不在列里：${columns.join(', ')}`)
  }
  let primaryIndex = null
  if (primaryKey !== null) {
    const seen = new Map()
    const duplicates = []
    let empty = 0
    rows.forEach((row, index) => {
      const raw = row[primaryKey]
      if (raw === null || raw === undefined || String(raw).trim() === '') {
        empty += 1
        return
      }
      const key = displayValue(raw)
      if (seen.has(key)) duplicates.push({ value: key, rows: [seen.get(key), index] })
      else seen.set(key, index)
    })
    if (empty > 0) {
      throw new NoCodeDbError('primary_key_empty', `primaryKey ${primaryKey} 有 ${empty} 行是空值：主键不能为空`, {
        hint: '先补全主键，或不要声明 primaryKey（本包不会替你挑一个代替值）',
      })
    }
    if (duplicates.length > 0) {
      throw new NoCodeDbError('duplicate_key', `primaryKey ${primaryKey} 有 ${duplicates.length} 组重复值（例：${duplicates.slice(0, 3).map((item) => item.value).join(', ')}）`, {
        hint: '主键要求唯一：先去重，或改用别的字段/不声明主键',
      })
    }
    primaryIndex = { field: primaryKey, unique: true, distinct: seen.size }
  }

  const fieldStats = {}
  for (const field of fields) {
    fieldStats[field.name] = { type: field.type, empty: field.emptyCount, distinct: field.distinct }
  }
  const result = writeTable(dataDir, name, rows, {
    source: source.label,
    primaryKey,
    fields,
    index: { primaryKey: primaryIndex, fieldStats },
  })

  return {
    action: 'ingest',
    tool: TOOL_NAME,
    version: VERSION,
    table: name,
    dataDir,
    format: source.format,
    source: source.label,
    rowCount: rows.length,
    columnCount: columns.length,
    fields: fields.map((field) => ({ name: field.name, type: field.type, typeLabel: field.typeLabel, emptyCount: field.emptyCount, distinct: field.distinct })),
    primaryKey,
    index: result.meta.index,
    files: result.files,
    coerceTypes: options.coerceTypes,
    warnings: source.warnings,
    notes: [
      `表 ${name} 已写入 ${dataDir}（JSONL + catalog.json，均原子写）`,
      fields.some((field) => field.type === 'mixed')
        ? `有 mixed 字段：${fields.filter((field) => field.type === 'mixed').map((field) => field.name).join(', ')}——这些列参与比较时会被跳过并计入 skippedRows`
        : '所有列类型一致，可以放心比较与聚合',
      '源文件没有被修改：ingest 只读源，写只写 dataDir',
    ],
    limitations: [...LIMITATIONS],
  }
}

/**
 * 读表并组装查询上下文。
 * @param {string} dataDir 数据目录
 * @param {string} table 表名
 * @param {object} options 选项
 * @returns {{rows:Array<object>, fields:string[], fieldTypes:Record<string,string>, meta:object}} 上下文
 */
function loadTable(dataDir, table, options) {
  const { rows, fields, meta } = readTable(dataDir, table)
  const fieldTypes = Object.fromEntries((meta.fields ?? []).map((field) => [field.name, field.type]))
  return { rows, fields: fields.length > 0 ? fields : collectColumns(rows), fieldTypes, meta, options }
}

/**
 * 动作：query —— 结构化 JSON 查询。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 查询结果
 */
export function queryAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions({ ...rawOptions, ...(args.dataDir ? { dataDir: args.dataDir } : {}) })
  const dataDir = resolveDataDir(args.dataDir ?? options.dataDir)
  const table = validateTableName(args.table ?? args.name)
  const context = loadTable(dataDir, table, options)
  const query = normalizeQuery(args.query ?? args, context.fields, {
    defaultLimit: options.defaultLimit,
    maxLimit: options.maxLimit,
  })
  const result = runQuery({ rows: context.rows, fields: context.fields, fieldTypes: context.fieldTypes, query, options })
  return {
    action: 'query',
    tool: TOOL_NAME,
    version: VERSION,
    table,
    dataDir,
    query: { select: query.select, where: query.where, orderBy: query.orderBy, limit: query.limit, offset: query.offset },
    ...result,
    fieldTypes: context.fieldTypes,
    notes: [
      `表 ${table} 共 ${context.rows.length} 行，条件命中 ${result.total} 行，本次返回 ${result.returned} 行`,
      result.skippedRows > 0
        ? `有 ${result.skippedRows} 行因为条件无法比较被跳过（空值 ${result.skipped.empty} / mixed ${result.skipped.mixed} / 类型不符 ${result.skipped.typeMismatch} / 不可排序 ${result.skipped.nonComparable}）`
        : '没有行因为类型或空值被跳过',
      result.truncated ? `结果被 limit=${query.limit} 截断，需要更多请调大 limit 或加 offset` : '结果完整返回',
    ],
    limitations: [...LIMITATIONS],
  }
}

/**
 * 动作：aggregate —— group by + 聚合。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 聚合结果
 */
export function aggregateAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions({ ...rawOptions, ...(args.dataDir ? { dataDir: args.dataDir } : {}) })
  const dataDir = resolveDataDir(args.dataDir ?? options.dataDir)
  const table = validateTableName(args.table ?? args.name)
  const context = loadTable(dataDir, table, options)
  const plan = normalizeAggregate(args.query ?? args, context.fields, context.fieldTypes)
  const whereQuery = normalizeQuery({ where: plan.where }, context.fields, { defaultLimit: options.defaultLimit, maxLimit: options.maxLimit })
  const filtered = filterRows({ rows: context.rows, fieldTypes: context.fieldTypes, conditions: whereQuery.where, options })
  const result = runAggregate({ rows: filtered.rows, fieldTypes: context.fieldTypes, plan })
  return {
    action: 'aggregate',
    tool: TOOL_NAME,
    version: VERSION,
    table,
    dataDir,
    aggregate: { groupBy: plan.groupBy, metrics: plan.metrics, where: plan.where },
    ...result,
    filteredRows: filtered.rows.length,
    skippedRows: filtered.skipped.total,
    skipped: filtered.skipped,
    fieldTypes: context.fieldTypes,
    notes: [
      `按 ${plan.groupBy.length === 0 ? '(不分组)' : plan.groupBy.join(' + ')} 聚合出 ${result.groupCount} 组，覆盖 ${result.totalRows} 行`,
      'avg / sum 的分母是非空样本数，每项都带 n；n = 0 时 value 是 null（不是 0）',
      '字符串 / mixed 字段的 sum、avg 会被直接拒绝（type_error），不会硬算成 0',
    ],
    limitations: [...LIMITATIONS],
  }
}

/**
 * 动作：join —— 两张表按 key 连。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} join 结果
 */
export function joinAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions({ ...rawOptions, ...(args.dataDir ? { dataDir: args.dataDir } : {}) })
  const dataDir = resolveDataDir(args.dataDir ?? options.dataDir)
  const leftTable = validateTableName(args.leftTable ?? args.left?.table ?? args.left)
  const rightTable = validateTableName(args.rightTable ?? args.right?.table ?? args.right)
  const left = loadTable(dataDir, leftTable, options)
  const right = loadTable(dataDir, rightTable, options)
  const plan = normalizeJoin(
    {
      how: args.how,
      leftKey: args.leftKey ?? args.left?.key ?? args.leftField,
      rightKey: args.rightKey ?? args.right?.key ?? args.rightField,
      leftAlias: args.leftAlias,
      rightAlias: args.rightAlias,
      select: args.select,
      limit: args.limit,
      offset: args.offset,
    },
    { fields: left.fields, fieldTypes: left.fieldTypes },
    { fields: right.fields, fieldTypes: right.fieldTypes },
  )
  // 可选：先用 where 过滤左表（join 前的筛选）
  const filtered = args.where
    ? filterRows({
      rows: left.rows,
      fieldTypes: left.fieldTypes,
      conditions: normalizeQuery({ where: args.where }, left.fields, { defaultLimit: options.defaultLimit, maxLimit: options.maxLimit }).where,
      options,
    })
    : { rows: left.rows, skipped: { total: 0, empty: 0, mixed: 0, typeMismatch: 0, nonComparable: 0 } }
  const result = runJoin({ leftRows: filtered.rows, rightRows: right.rows, plan })
  return {
    action: 'join',
    tool: TOOL_NAME,
    version: VERSION,
    leftTable,
    rightTable,
    dataDir,
    how: plan.how,
    keys: result.keys,
    rows: result.rows,
    fields: result.fields,
    matchedRows: result.matchedRows,
    returned: result.returned,
    truncated: result.truncated,
    skippedRows: result.skippedRows + filtered.skipped.total,
    skipped: { ...result.skipped, leftFiltered: filtered.skipped.total, leftFilterDetail: filtered.skipped },
    notes: [
      `${plan.how} join：${leftTable}(${plan.leftKey}) → ${rightTable}(${plan.rightKey})，命中 ${result.matchedRows} 行`,
      result.keys.typeConsistent ? '两侧 key 类型一致' : `两侧 key 类型不同（${result.keys.leftType} vs ${result.keys.rightType}）：按文本比较，已计入 typeMismatch`,
      '一对多会输出多行（这是 join 的正常语义）',
    ],
    limitations: [...LIMITATIONS],
  }
}

/**
 * 动作：export —— 导出 CSV / JSON。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 导出结果
 */
export function exportAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions({ ...rawOptions, ...(args.dataDir ? { dataDir: args.dataDir } : {}) })
  const format = String(args.format ?? 'csv').toLowerCase()
  if (!EXPORT_FORMATS.includes(format)) {
    throw new NoCodeDbError('unsupported_format', `不支持的导出格式 ${JSON.stringify(args.format)}：只支持 ${EXPORT_FORMATS.join(' / ')}`)
  }

  let rows
  let columns
  let table = null
  if (Array.isArray(args.rows)) {
    rows = args.rows
    columns = Array.isArray(args.columns) && args.columns.length > 0 ? args.columns.map(String) : collectColumns(rows)
  } else if (args.table !== undefined || args.name !== undefined) {
    const dataDir = resolveDataDir(args.dataDir ?? options.dataDir)
    table = validateTableName(args.table ?? args.name)
    const context = loadTable(dataDir, table, options)
    const query = normalizeQuery(args.query ?? args, context.fields, { defaultLimit: options.defaultLimit, maxLimit: options.maxLimit })
    const result = runQuery({ rows: context.rows, fields: context.fields, fieldTypes: context.fieldTypes, query, options })
    rows = result.rows
    columns = query.select
  } else {
    throw new NoCodeDbError('missing_input', 'export 需要 table（导出查询结果）或 rows（直接导出给定行）')
  }

  const outFile = args.outFile ?? args.out ?? null
  const exported = exportRows({ rows, columns, format, outFile })
  if (exported.written === null && exported.bytes > MAX_INLINE_EXPORT_BYTES) {
    throw new NoCodeDbError('export_too_large', `导出内容 ${exported.bytes} 字节，超过内联上限 ${MAX_INLINE_EXPORT_BYTES} 字节`, {
      hint: '传 outFile 落盘，或加 where/limit 缩小结果',
    })
  }
  return {
    action: 'export',
    tool: TOOL_NAME,
    version: VERSION,
    table,
    format: exported.format,
    rowCount: rows.length,
    columns,
    bytes: exported.bytes,
    written: exported.written,
    content: exported.written === null ? exported.content : null,
    preview: exported.written === null ? exported.content.split('\n').slice(0, 6) : null,
    notes: [
      exported.written === null ? '内容在 content 里（没有落盘）' : `已原子写入 ${exported.written}（${exported.bytes} 字节）`,
      '导出只写你给的目标路径，不改源文件、不动表库里的数据',
    ],
    limitations: [...LIMITATIONS],
  }
}

/**
 * 统一入口：按 action 分发。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 结果
 */
export function runNoCodeDb(args = {}, rawOptions = {}) {
  const action = String(args.action ?? '').trim()
  if (action === '') {
    throw new NoCodeDbError('missing_action', `需要 action：${ACTIONS.join(' / ')}`, {
      hint: '例如 { action: "ingest", name: "people", file: "/tmp/people.csv", dataDir: "/tmp/tables" }',
    })
  }
  if (!ACTIONS.includes(action)) {
    throw new NoCodeDbError('unknown_action', `未知 action ${JSON.stringify(action)}：只支持 ${ACTIONS.join(' / ')}`)
  }
  if (action === 'ingest') return ingestAction(args, rawOptions)
  if (action === 'query') return queryAction(args, rawOptions)
  if (action === 'aggregate') return aggregateAction(args, rawOptions)
  if (action === 'join') return joinAction(args, rawOptions)
  return exportAction(args, rawOptions)
}

export { AGGREGATES, OPS, JOIN_KINDS, renderTable, coerceForType, isNumericType }
