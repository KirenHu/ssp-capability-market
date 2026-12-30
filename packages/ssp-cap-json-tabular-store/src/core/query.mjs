/**
 * 查询：**结构化 JSON**，不解析任何 SQL 字符串。
 *
 * ```js
 * {
 *   select: ['name', 'score'],                  // 省略 = 全部字段（按表定义顺序）
 *   where: { score: { op: '>=', value: 60 } },  // 多字段之间是 AND；不写 = 全表
 *   orderBy: [{ field: 'score', dir: 'desc' }],
 *   limit: 20, offset: 0
 * }
 * ```
 *
 * 支持 8 种 op：`= != > >= < <= in like`。**其它一律报 `unsupported_op`**，绝不降级成「忽略这个条件」——
 * 静默忽略条件比报错更危险：用户会以为筛过了，其实拿到了全表。
 *
 * 类型与空值语义（写死，测试锁死）：
 * - 字段类型是 `mixed` → 该条件对每一行都**不匹配**，并计入 `skipped.mixed`；
 * - 单元格为空（null / '' / 空白） → 不匹配，计入 `skipped.empty`；
 * - 值无法按字段类型转换 → 不匹配，计入 `skipped.typeMismatch`；
 * - 布尔字段做 `> >= < <=` 没有意义 → 计入 `skipped.nonComparable`；
 * - `like` 只允许「前后各一个 `%`」的四种形态：`x`、`x%`、`%x`、`%x%`；
 *   其他形态（`x%y`、`%x%y`、含 `_`）一律 `unsupported_pattern`；
 * - 数值字段用 `like` 是类型错误（`type_mismatch`），不做字符串兜底。
 */

import { coerceForType, displayValue, isOrderedType, isNumericType } from './types.mjs'

/** 支持的 op（顺序固定，报错信息里原样列出）。 */
export const OPS = Object.freeze(['=', '!=', '>', '>=', '<', '<=', 'in', 'like'])

/** 默认返回条数与硬上限（可在配置里改）。 */
export const DEFAULT_LIMIT = 100
export const MAX_LIMIT = 10000

/**
 * 规整查询对象：缺省值、类型检查、未知字段检查。
 * @param {object} raw 原始查询
 * @param {string[]} fields 表的字段名
 * @param {{defaultLimit?:number, maxLimit?:number}} [options] 选项
 * @returns {object} 规整后的查询
 */
export function normalizeQuery(raw = {}, fields = [], options = {}) {
  const query = raw ?? {}
  const defaultLimit = Number(options.defaultLimit ?? DEFAULT_LIMIT)
  const maxLimit = Number(options.maxLimit ?? MAX_LIMIT)
  const fieldSet = new Set(fields)

  const selectRaw = query.select ?? query.fields ?? null
  let select = fields.slice()
  if (selectRaw !== null && selectRaw !== undefined) {
    if (!Array.isArray(selectRaw) || selectRaw.some((item) => typeof item !== 'string')) {
      const error = new Error('select 必须是字段名数组，例如 ["name","score"]')
      error.code = 'invalid_select'
      throw error
    }
    for (const field of selectRaw) {
      if (!fieldSet.has(field)) {
        const error = new Error(`select 里有表里不存在的字段 ${JSON.stringify(field)}；可用字段：${fields.join(', ')}`)
        error.code = 'unknown_field'
        throw error
      }
    }
    select = selectRaw.slice()
  }

  const where = normalizeWhere(query.where, fieldSet, fields)
  const orderBy = normalizeOrderBy(query.orderBy, fieldSet, fields)
  const limit = readLimit(query.limit, defaultLimit, maxLimit)
  const offset = readOffset(query.offset)

  return { select, where, orderBy, limit, offset }
}

/**
 * 规整 where：`{field: {op, value}}`；也接受 `{field: 值}` 简写（等价 `=`）。
 * @param {unknown} raw 原始 where
 * @param {Set<string>} fieldSet 字段集合
 * @param {string[]} fields 字段列表（报错用）
 * @returns {Array<object>} 条件数组
 */
export function normalizeWhere(raw, fieldSet, fields) {
  if (raw === undefined || raw === null) return []
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    const error = new Error('where 必须是对象：{ 字段: { op, value } }，多字段之间是 AND')
    error.code = 'invalid_where'
    throw error
  }
  const conditions = []
  for (const [field, spec] of Object.entries(raw)) {
    if (!fieldSet.has(field)) {
      const error = new Error(`where 里有表里不存在的字段 ${JSON.stringify(field)}；可用字段：${fields.join(', ')}`)
      error.code = 'unknown_field'
      throw error
    }
    if (spec !== null && typeof spec === 'object' && !Array.isArray(spec) && (spec.op !== undefined || spec.value !== undefined)) {
      const op = String(spec.op ?? '=')
      if (!OPS.includes(op)) {
        const error = new Error(`不支持的 op ${JSON.stringify(op)}：只支持 ${OPS.join(' ')}（未知 op 不会降级成"忽略这个条件"）`)
        error.code = 'unsupported_op'
        error.hint = `可用 op：${OPS.join(' ')}`
        throw error
      }
      if (spec.value === undefined) {
        const error = new Error(`条件 ${field} 缺 value`)
        error.code = 'invalid_where'
        throw error
      }
      if (op === 'in' && !Array.isArray(spec.value)) {
        const error = new Error(`op "in" 的 value 必须是数组，例如 { op: "in", value: [1,2,3] }`)
        error.code = 'invalid_where'
        throw error
      }
      if (op === 'like' && typeof spec.value !== 'string') {
        const error = new Error('op "like" 的 value 必须是字符串（如 "auto%"）')
        error.code = 'invalid_where'
        throw error
      }
      conditions.push({ field, op, value: spec.value })
      continue
    }
    // 简写：{ field: 值 } 等价于 { op: '=', value: 值 }
    conditions.push({ field, op: '=', value: spec })
  }
  return conditions
}

/**
 * 规整 orderBy。
 * @param {unknown} raw 原始 orderBy
 * @param {Set<string>} fieldSet 字段集合
 * @param {string[]} fields 字段列表
 * @returns {Array<object>} 排序项
 */
export function normalizeOrderBy(raw, fieldSet, fields) {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list.map((item) => {
    const field = typeof item === 'string' ? item : item?.field
    const dir = String((typeof item === 'object' && item?.dir) || 'asc').toLowerCase()
    if (!fieldSet.has(field)) {
      const error = new Error(`orderBy 里有表里不存在的字段 ${JSON.stringify(field)}；可用字段：${fields.join(', ')}`)
      error.code = 'unknown_field'
      throw error
    }
    if (dir !== 'asc' && dir !== 'desc') {
      const error = new Error(`orderBy.dir 只支持 asc / desc，收到 ${JSON.stringify(dir)}`)
      error.code = 'invalid_order'
      throw error
    }
    return { field, dir }
  })
}

/**
 * 读 limit。
 * @param {unknown} value 原始值
 * @param {number} fallback 默认
 * @param {number} max 硬上限
 * @returns {number} 条数
 */
export function readLimit(value, fallback, max) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) {
    const error = new Error(`limit 必须是非负数字，收到 ${JSON.stringify(value)}`)
    error.code = 'invalid_limit'
    throw error
  }
  return Math.min(max, Math.floor(number))
}

/**
 * 读 offset。
 * @param {unknown} value 原始值
 * @returns {number} 偏移
 */
export function readOffset(value) {
  if (value === undefined || value === null || value === '') return 0
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) {
    const error = new Error(`offset 必须是非负数字，收到 ${JSON.stringify(value)}`)
    error.code = 'invalid_offset'
    throw error
  }
  return Math.floor(number)
}

/**
 * 把 `like` 模式解析成可执行判断。
 * @param {string} pattern 模式（只支持前后 %）
 * @returns {{kind:'exact'|'prefix'|'suffix'|'contains', text:string}} 解析结果
 */
export function parseLikePattern(pattern) {
  const text = String(pattern)
  const atStart = text.startsWith('%')
  const atEnd = text.endsWith('%')
  const core = text.replace(/^%/, '').replace(/%$/, '')
  if (core.includes('%') || core.includes('_')) {
    const error = new Error(`不支持的 like 模式 ${JSON.stringify(pattern)}：只支持 x / x% / %x / %x% 四种「前后各一个 %」的形态，_ 通配与中间 % 都不支持`)
    error.code = 'unsupported_pattern'
    throw error
  }
  if (atStart && atEnd) return { kind: 'contains', text: core }
  if (atEnd) return { kind: 'prefix', text: core }
  if (atStart) return { kind: 'suffix', text: core }
  return { kind: 'exact', text: core }
}

/**
 * 判断单行是否满足单个条件。
 * @param {object} row 行
 * @param {object} condition 条件
 * @param {string} fieldType 字段类型
 * @param {{likeCaseSensitive?:boolean}} options 选项
 * @returns {{match:boolean, skipReason?:string}} 判定
 */
export function matchesCondition(row, condition, fieldType, options = {}) {
  const raw = row?.[condition.field]
  const coerced = coerceForType(raw, fieldType)
  if (!coerced.ok) return { match: false, skipReason: coerced.reason ?? 'typeMismatch' }

  const { op, value } = condition
  if (op === 'like') {
    if (fieldType !== 'string') {
      const error = new Error(`字段 ${condition.field} 的类型是 ${fieldType}，like 只支持 string 字段（数值请用 = / > / in）`)
      error.code = 'type_mismatch'
      throw error
    }
    const pattern = parseLikePattern(String(value))
    const caseSensitive = options.likeCaseSensitive === true
    const haystack = caseSensitive ? String(coerced.value) : String(coerced.value).toLowerCase()
    const needle = caseSensitive ? pattern.text : pattern.text.toLowerCase()
    if (pattern.kind === 'exact') return { match: haystack === needle }
    if (pattern.kind === 'prefix') return { match: haystack.startsWith(needle) }
    if (pattern.kind === 'suffix') return { match: haystack.endsWith(needle) }
    return { match: haystack.includes(needle) }
  }

  if (op === 'in') {
    const list = Array.isArray(value) ? value : []
    for (const candidate of list) {
      const target = coerceForType(candidate, fieldType)
      if (!target.ok) continue
      if (target.value === coerced.value) return { match: true }
    }
    return { match: false }
  }

  const target = coerceForType(value, fieldType)
  if (!target.ok) {
    const error = new Error(`条件值 ${JSON.stringify(value)} 不能按字段 ${condition.field} 的类型（${fieldType}）解释`)
    error.code = 'type_mismatch'
    throw error
  }

  if (op === '>=' || op === '>' || op === '<=' || op === '<') {
    if (!isOrderedType(fieldType)) return { match: false, skipReason: 'nonComparable' }
    const left = coerced.value
    const right = target.value
    if (op === '>') return { match: left > right }
    if (op === '>=') return { match: left >= right }
    if (op === '<') return { match: left < right }
    return { match: left <= right }
  }
  if (op === '=') return { match: coerced.value === target.value }
  // !=
  return { match: coerced.value !== target.value }
}

/**
 * 执行查询（纯函数，不碰磁盘）。
 * @param {object} params 参数
 * @param {Array<object>} params.rows 全量行
 * @param {string[]} params.fields 字段名（表定义顺序）
 * @param {Record<string,string>} params.fieldTypes 字段类型
 * @param {object} params.query normalizeQuery 的结果
 * @param {{likeCaseSensitive?:boolean}} [params.options] 选项
 * @returns {object} 查询结果
 */
export function filterRows({ rows, fieldTypes, conditions = [], options = {} }) {
  const matched = []
  const skipped = { total: 0, empty: 0, mixed: 0, typeMismatch: 0, nonComparable: 0 }

  for (const row of rows) {
    let skipReason = null
    let selected = true
    for (const condition of conditions) {
      const verdict = matchesCondition(row, condition, fieldTypes[condition.field] ?? 'string', options)
      if (verdict.skipReason) {
        skipReason = verdict.skipReason
        break
      }
      if (!verdict.match) {
        selected = false
        break
      }
    }
    if (skipReason !== null) {
      skipped.total += 1
      if (Object.prototype.hasOwnProperty.call(skipped, skipReason)) skipped[skipReason] += 1
      continue
    }
    if (selected) matched.push(row)
  }
  return { rows: matched, skipped }
}

/**
 * 执行查询（纯函数，不碰磁盘）。
 * @param {object} params 参数
 * @param {Array<object>} params.rows 全量行
 * @param {string[]} params.fields 字段名（表定义顺序）
 * @param {Record<string,string>} params.fieldTypes 字段类型
 * @param {object} params.query normalizeQuery 的结果
 * @param {{likeCaseSensitive?:boolean}} [params.options] 选项
 * @returns {object} 查询结果
 */
export function runQuery({ rows, fields, fieldTypes, query, options = {} }) {
  const filtered = filterRows({ rows, fieldTypes, conditions: query.where ?? [], options })
  const sorted = sortRows(filtered.rows, query.orderBy ?? [], fieldTypes)
  const offset = query.offset ?? 0
  const limit = query.limit ?? DEFAULT_LIMIT
  const page = sorted.slice(offset, offset + limit)
  const projected = page.map((row) => projectRow(row, query.select))

  return {
    rows: projected,
    fields: query.select,
    total: sorted.length,
    returned: projected.length,
    truncated: sorted.length > offset + projected.length,
    skippedRows: filtered.skipped.total,
    skipped: filtered.skipped,
    index: { offset, limit },
  }
}

/**
 * 按 orderBy 排序（空值永远排最后；mixed 列按显示文本比）。
 * @param {Array<object>} rows 行
 * @param {Array<object>} orderBy 排序项
 * @param {Record<string,string>} fieldTypes 字段类型
 * @returns {Array<object>} 排序后的行
 */
export function sortRows(rows, orderBy, fieldTypes) {
  if (!Array.isArray(orderBy) || orderBy.length === 0) return rows.slice()
  const compare = (left, right) => {
    for (const item of orderBy) {
      const type = fieldTypes[item.field] ?? 'string'
      const a = coerceForType(left?.[item.field], type)
      const b = coerceForType(right?.[item.field], type)
      const aEmpty = !a.ok
      const bEmpty = !b.ok
      if (aEmpty && bEmpty) continue
      if (aEmpty) return 1 // 空值排最后
      if (bEmpty) return -1
      let delta = 0
      if (isNumericType(type) || type === 'boolean') {
        delta = Number(a.value) - Number(b.value)
      } else {
        delta = String(a.value) < String(b.value) ? -1 : String(a.value) > String(b.value) ? 1 : 0
      }
      if (delta !== 0) return item.dir === 'desc' ? -delta : delta
    }
    return 0
  }
  return rows.slice().sort(compare)
}

/**
 * 只保留 select 的字段（保持 select 顺序）。
 * @param {object} row 行
 * @param {string[]} select 字段
 * @returns {object} 投影后的行
 */
export function projectRow(row, select) {
  const out = {}
  for (const field of select ?? []) out[field] = row?.[field] ?? null
  return out
}

/**
 * 把行渲染成给人看的文本表格（CLI 用）。
 * @param {Array<object>} rows 行
 * @param {string[]} fields 字段
 * @param {{limit?:number}} [options] 选项
 * @returns {string[]} 文本行
 */
export function renderTable(rows, fields, options = {}) {
  const limit = options.limit ?? 20
  const widths = fields.map((field) => Math.max(field.length, ...rows.slice(0, limit).map((row) => displayValue(row?.[field]).length)))
  const line = (cells) => cells.map((cell, position) => String(cell).padEnd(widths[position])).join('  ')
  const lines = [line(fields)]
  for (const row of rows.slice(0, limit)) lines.push(line(fields.map((field) => displayValue(row?.[field]))))
  if (rows.length > limit) lines.push(`… 还有 ${rows.length - limit} 行（用 --json 取全量）`)
  return lines
}
