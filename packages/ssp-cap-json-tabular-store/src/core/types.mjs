/**
 * 类型推断：保守口径，**绝不为了好看强行归类**。
 *
 * 六种值类型 + 聚合后的 mixed：
 * - `integer` / `number` / `boolean` / `date` / `string` / `empty`
 * - 一个字段里出现两类以上非空类型 → `mixed`，并如实给分布（如 `mixed(integer 0.6, string 0.4)`）
 *
 * 保守规则（本包自己实现，与 dataset 家族的思路一致但代码不复用）：
 * - `007` → string（前导零是编号，不是数字）
 * - `1,234` → string（千分位不是数字）
 * - `1.2.3`、`2026-02-31` → string（多小数点、不存在的日期都不算）
 * - 超过 `Number.MAX_SAFE_INTEGER` 的整数 → string（JS 会悄悄丢精度，宁可当字符串）
 *
 * 口径写死在这里的理由：查询比较、聚合、join、导出全都要用同一套类型判断，
 * 一旦某处「猜」成数字，别处就会给出互相矛盾的答案。
 */

/** 六种值类型。 */
export const VALUE_TYPES = Object.freeze(['integer', 'number', 'boolean', 'date', 'string', 'empty'])

/** 字段类型 = 六种值类型 + mixed。 */
export const FIELD_TYPES = Object.freeze([...VALUE_TYPES, 'mixed'])

/** 整数形态：可带正负号，但不许前导零（`0` 本身可以）。 */
const INTEGER_RE = /^[+-]?(0|[1-9]\d*)$/

/** 小数 / 科学计数：同样不许前导零。 */
const NUMBER_RE = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/

/** 日期：`YYYY-MM-DD` 或带时间的 ISO 8601（Z / ±hh:mm 都认）。 */
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * 判断是不是真实存在的日历日期（拦掉 2026-02-31、25:00 这类）。
 * @param {string} text 文本
 * @returns {boolean} 是否合法日期
 */
export function isCalendarDate(text) {
  const match = DATE_RE.exec(String(text))
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (day > daysInMonth) return false
  if (match[4] !== undefined) {
    const hour = Number(match[4])
    const minute = Number(match[5])
    const second = match[6] === undefined ? 0 : Number(match[6])
    if (hour > 23 || minute > 59 || second > 59) return false
  }
  return true
}

/**
 * 把一个原始值归类（保守）。
 * @param {unknown} raw 原始值（CSV 里是字符串，JSON 里可能是各种类型）
 * @returns {'integer'|'number'|'boolean'|'date'|'string'|'empty'} 类型
 */
export function classifyValue(raw) {
  if (raw === null || raw === undefined) return 'empty'
  if (typeof raw === 'boolean') return 'boolean'
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 'string'
    return Number.isInteger(raw) && Math.abs(raw) <= Number.MAX_SAFE_INTEGER ? 'integer' : 'number'
  }
  if (typeof raw === 'object') return 'string' // 对象 / 数组：不展开、不猜，按 string 存
  const text = String(raw).trim()
  if (text === '') return 'empty'
  if (/^(true|false)$/i.test(text)) return 'boolean'
  if (INTEGER_RE.test(text)) {
    const value = Number(text)
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? 'integer' : 'string'
  }
  if (NUMBER_RE.test(text)) {
    const value = Number(text)
    return Number.isFinite(value) ? 'number' : 'string'
  }
  if (isCalendarDate(text)) return 'date'
  return 'string'
}

/**
 * 由一列值的类型分布推断字段类型。
 * @param {Record<string, number>} counts 各类型计数
 * @returns {{type:string, typeLabel:string, distribution:object}} 字段类型
 */
export function summarizeFieldType(counts) {
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0)
  const nonEmpty = VALUE_TYPES.filter((type) => type !== 'empty').reduce((sum, type) => sum + (counts[type] ?? 0), 0)
  const present = VALUE_TYPES.filter((type) => type !== 'empty' && (counts[type] ?? 0) > 0)

  if (nonEmpty === 0) {
    return { type: 'empty', typeLabel: 'empty（整列都没有值）', distribution: { ...counts } }
  }
  if (present.length === 1) {
    const type = present[0]
    return { type, typeLabel: type, distribution: { ...counts } }
  }
  // integer + number 同时出现 = 数值列（仍然可以比较与求和），不当 mixed
  if (present.length === 2 && present.includes('integer') && present.includes('number')) {
    return { type: 'number', typeLabel: 'number（integer + number 混合，按数值处理）', distribution: { ...counts } }
  }
  const parts = present.map((type) => `${type} ${((counts[type] ?? 0) / nonEmpty).toFixed(1)}`)
  return {
    type: 'mixed',
    typeLabel: `mixed(${parts.join(', ')})`,
    distribution: { ...counts, _total: total, _nonEmpty: nonEmpty },
  }
}

/**
 * 给整列值做类型画像。
 * @param {unknown[]} values 列值
 * @returns {{type:string, typeLabel:string, distribution:object, emptyCount:number, nonEmptyCount:number}} 画像
 */
export function profileColumn(values) {
  const counts = Object.fromEntries(VALUE_TYPES.map((type) => [type, 0]))
  for (const value of values) counts[classifyValue(value)] += 1
  const summary = summarizeFieldType(counts)
  return {
    ...summary,
    emptyCount: counts.empty,
    nonEmptyCount: values.length - counts.empty,
  }
}

/**
 * 判断一个字段类型能不能做数值运算（sum / avg）。
 * @param {string} type 字段类型
 * @returns {boolean} 能否
 */
export function isNumericType(type) {
  return type === 'integer' || type === 'number'
}

/**
 * 判断一个字段类型能不能排序 / 比较大小。
 * @param {string} type 字段类型
 * @returns {boolean} 能否
 */
export function isOrderedType(type) {
  return type === 'integer' || type === 'number' || type === 'date' || type === 'string'
}

/**
 * 把一个值按字段类型转成可比较 / 可计算的形式。
 * @param {unknown} value 原值
 * @param {string} type 字段类型
 * @returns {{ok:boolean, value?:number|string|boolean, reason?:string}} 转换结果
 */
export function coerceForType(value, type) {
  if (value === null || value === undefined) return { ok: false, reason: 'empty' }
  if (typeof value === 'string' && value.trim() === '') return { ok: false, reason: 'empty' }
  if (type === 'mixed') return { ok: false, reason: 'mixed' }
  if (isNumericType(type)) {
    const number = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(number)) return { ok: false, reason: 'typeMismatch' }
    return { ok: true, value: number }
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return { ok: true, value }
    const text = String(value).trim().toLowerCase()
    if (text === 'true') return { ok: true, value: true }
    if (text === 'false') return { ok: true, value: false }
    return { ok: false, reason: 'typeMismatch' }
  }
  if (type === 'date') {
    const text = String(value).trim()
    if (!isCalendarDate(text)) return { ok: false, reason: 'typeMismatch' }
    return { ok: true, value: normalizeDate(text) }
  }
  // string（以及空字段兜底）
  return { ok: true, value: String(value) }
}

/**
 * 把日期规整成可字典序比较的形式（只有日期的补 00:00:00；带时区的转 UTC）。
 * @param {string} text 日期文本
 * @returns {string} 规整后的 ISO 文本
 */
export function normalizeDate(text) {
  const value = String(text).trim()
  if (!value.includes('T') && !value.includes(' ')) return `${value}T00:00:00`
  const parsed = Date.parse(value.includes(' ') ? value.replace(' ', 'T') : value)
  if (!Number.isFinite(parsed)) return value
  return new Date(parsed).toISOString()
}

/**
 * 把一个值转成展示用文本（导出与渲染共用）。
 * @param {unknown} value 值
 * @returns {string} 文本
 */
export function displayValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}
