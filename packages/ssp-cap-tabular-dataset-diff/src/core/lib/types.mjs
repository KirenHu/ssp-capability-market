/**
 * 类型推断：**保守**优先。
 *
 * 认六种：integer / number / boolean / date / string / empty。
 * 两类以上同时出现 → `mixed`，并**如实给分布**（如 `mixed(integer 0.6, string 0.4)`），
 * 绝不为了好看把 mixed 强行归成某一类。
 *
 * 保守的具体做法（都是「宁可当字符串」）：
 *   - `007`、`+1,234`、`1.2.3` → string（前导零/千分位/多小数点不当数字）
 *   - 超过 Number.MAX_SAFE_INTEGER 的整数 → string（JS 会悄悄丢精度）
 *   - `2026-99-99` → string（日历上不存在的日期不当 date）
 *   - `NaN`/`Infinity` → string（JSON 里它们本来也不合法）
 */

import { sha256Hex } from './io.mjs'

/** 六种值类型 + mixed。 */
export const VALUE_TYPES = Object.freeze(['integer', 'number', 'boolean', 'date', 'string', 'empty'])

/** 整数形态：允许正负号，但**不许前导零**（`0` 本身可以）。 */
const INTEGER_RE = /^[+-]?(0|[1-9]\d*)$/

/** 小数/科学计数：同样不许前导零。 */
const NUMBER_RE = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/

/** 日期：YYYY-MM-DD 或带时间的 ISO 8601。 */
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * 把一个原始值归类。
 * @param {unknown} raw 原始值（CSV 里是字符串，JSONL 里可能是各种类型）
 * @returns {'integer'|'number'|'boolean'|'date'|'string'|'empty'} 类型
 */
export function classifyValue(raw) {
  if (raw === null || raw === undefined) return 'empty'
  if (typeof raw === 'boolean') return 'boolean'
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 'string'
    return Number.isInteger(raw) && Math.abs(raw) <= Number.MAX_SAFE_INTEGER ? 'integer' : 'number'
  }
  if (typeof raw === 'object') return 'string' // 对象/数组一律算 string（不展开，不猜）

  const text = String(raw).trim()
  if (text.length === 0) return 'empty'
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
 * 是否真实存在的日历日期（拦掉 2026-02-31 这种）。
 * @param {string} text 文本
 * @returns {boolean} 是否日期
 */
function isCalendarDate(text) {
  const match = DATE_RE.exec(text)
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
 * 给一个字段的全部值做画像。
 * @param {unknown[]} values 该字段的值（长度 = 用于画像的行数）
 * @returns {object} 画像：{type, counts, distribution, emptyCount, nonEmptyCount, ratio 说明}
 */
export function profileField(values) {
  const counts = Object.fromEntries(VALUE_TYPES.map((type) => [type, 0]))
  for (const value of values) counts[classifyValue(value)] += 1

  const total = values.length
  const emptyCount = counts.empty
  const nonEmptyCount = total - emptyCount
  const nonEmptyTypes = VALUE_TYPES.filter((type) => type !== 'empty' && counts[type] > 0)

  let type
  let distribution = []
  if (nonEmptyTypes.length === 0) {
    type = 'empty'
  } else if (nonEmptyTypes.length === 1) {
    type = nonEmptyTypes[0]
  } else {
    type = 'mixed'
    distribution = nonEmptyTypes
      .map((each) => ({ type: each, count: counts[each], ratio: round2(counts[each] / nonEmptyCount) }))
      .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
  }

  return {
    type,
    counts,
    distribution,
    total,
    emptyCount,
    emptyRatio: total === 0 ? 0 : round2(emptyCount / total),
    nonEmptyCount,
  }
}

/**
 * 四舍五入到两位（分布比例用；保留 2 位是为了显示稳定）。
 * @param {number} value 值
 * @returns {number} 结果
 */
function round2(value) {
  return Math.round(value * 100) / 100
}

/**
 * 把画像渲染成一行类型标签：`integer` / `mixed(integer 0.6, string 0.4)`。
 * @param {object} profile profileField 的结果
 * @returns {string} 类型标签
 */
export function formatType(profile) {
  if (!profile) return 'unknown'
  if (profile.type !== 'mixed') return profile.type
  return `mixed(${profile.distribution.map((item) => `${item.type} ${formatRatio(item.ratio)}`).join(', ')})`
}

/**
 * 比例格式化：0.6 显示 `0.6`，1 显示 `1`，0.125 显示 `0.13`（已 round2）。
 * @param {number} ratio 比例
 * @returns {string} 字符串
 */
function formatRatio(ratio) {
  return String(ratio)
}

/**
 * 取最多 n 个「不同」的样例值，长值只截断**显示**、比对用内容哈希。
 *
 * 为什么带 hash：快照里的样例被截断到 60 字符，如果只存截断后的字符串，
 * 「改在 60 字符之后」的差异就会被 diff 漏掉（假阴性）。所以每条样例存
 * `{preview, hash}`：preview 给人看（截断），hash 给 diff 判等（全量内容）。
 * @param {unknown[]} values 值
 * @param {{limit?:number, maxLength?:number}} [options] 选项
 * @returns {Array<{preview:string, hash:string}>} 样例
 */
export function sampleValues(values, options = {}) {
  const limit = options.limit ?? 5
  const maxLength = options.maxLength ?? 60
  const out = []
  const seen = new Set()
  for (const value of values) {
    const raw = typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value)
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const hash = sha256Hex(raw).slice(0, 12)
    if (seen.has(hash)) continue
    seen.add(hash)
    out.push({ preview: truncateValue(raw, maxLength), hash })
    if (out.length >= limit) break
  }
  return out
}

/**
 * 把样例项归一成 {preview, hash}（兼容旧快照里直接存字符串的情况）。
 * @param {{preview?:string,hash?:string}|string} entry 样例项
 * @returns {{preview:string, hash:string}} 归一结果
 */
export function asSampleEntry(entry) {
  if (entry && typeof entry === 'object') {
    return { preview: String(entry.preview ?? ''), hash: String(entry.hash ?? entry.preview ?? '') }
  }
  const text = String(entry ?? '')
  return { preview: text, hash: text }
}

/**
 * 把值变成短文本（长值截断并加省略号）。
 * @param {unknown} value 值
 * @param {number} maxLength 最大长度
 * @returns {string} 文本
 */
export function truncateValue(value, maxLength) {
  // 不做空白折叠：样例是**原文证据**，把换行压成空格会让 "a\nb" 与 "a b" 看起来一样
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value)
  const trimmed = text.trim()
  if (trimmed.length === 0) return ''
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed
}
