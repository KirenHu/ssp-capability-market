/**
 * 聚合：group by + 五种聚合，**口径显式**（这是最容易被糊弄过去的地方）。
 *
 * 每个指标都返回 `{value, n}`：
 * - `count`：`n` = 组内行数（不指定 field）或该字段非空值个数（指定 field）；
 * - `sum` / `avg` / `min` / `max`：`n` = **非空样本数**；
 * - `avg` 的分母是 `n`（非空样本数），**n = 0 时 `value` 返回 `null`，不是 0**；
 * - `sum` 在 n = 0 时同样返回 `null`（免得把「没有数据」读成「合计为 0」）。
 *
 * 拒绝而不是硬算：
 * - 对 string / mixed / boolean 字段做 `sum` 或 `avg` → `type_error`（字符串相加没有意义）；
 * - 对 mixed 字段做 `min` / `max` → `type_error`（一列里混着数字和文本时，谁大谁小说不清）；
 * - `min` / `max` 对 string / date 字段按字典序（date 已规整成 ISO，字典序即时间序）。
 */

import { coerceForType, isNumericType, isOrderedType } from './types.mjs'

/** 五种聚合。 */
export const AGGREGATES = Object.freeze(['count', 'sum', 'avg', 'min', 'max'])

/**
 * 规整聚合请求。
 * @param {object} raw 原始请求（{groupBy, metrics, where, limit}）
 * @param {string[]} fields 字段列表
 * @param {Record<string,string>} fieldTypes 字段类型
 * @returns {object} 规整后的计划
 */
export function normalizeAggregate(raw = {}, fields = [], fieldTypes = {}) {
  const fieldSet = new Set(fields)
  const groupByRaw = raw.groupBy ?? raw.group_by ?? null
  let groupBy = []
  if (groupByRaw !== null && groupByRaw !== undefined) {
    groupBy = Array.isArray(groupByRaw) ? groupByRaw.map(String) : [String(groupByRaw)]
  }
  for (const field of groupBy) {
    if (!fieldSet.has(field)) {
      const error = new Error(`groupBy 里有表里不存在的字段 ${JSON.stringify(field)}；可用字段：${fields.join(', ')}`)
      error.code = 'unknown_field'
      throw error
    }
  }

  const metricsRaw = raw.metrics ?? raw.aggregates ?? null
  if (!Array.isArray(metricsRaw) || metricsRaw.length === 0) {
    const error = new Error('aggregate 需要 metrics 数组，例如 [{ op: "avg", field: "score" }, { op: "count" }]')
    error.code = 'invalid_metrics'
    throw error
  }

  const metrics = metricsRaw.map((item) => {
    const op = String(item?.op ?? item?.aggregate ?? '').toLowerCase()
    if (!AGGREGATES.includes(op)) {
      const error = new Error(`不支持的聚合 ${JSON.stringify(item?.op)}：只支持 ${AGGREGATES.join(' / ')}`)
      error.code = 'unsupported_aggregate'
      throw error
    }
    const field = item?.field === undefined || item?.field === null ? null : String(item.field)
    if (field !== null && !fieldSet.has(field)) {
      const error = new Error(`聚合里有表里不存在的字段 ${JSON.stringify(field)}；可用字段：${fields.join(', ')}`)
      error.code = 'unknown_field'
      throw error
    }
    if (field === null && op !== 'count') {
      const error = new Error(`聚合 ${op} 必须指定 field（只有 count 可以不带字段）`)
      error.code = 'invalid_metrics'
      throw error
    }
    if (field !== null) {
      const type = fieldTypes[field] ?? 'string'
      if ((op === 'sum' || op === 'avg') && !isNumericType(type)) {
        const error = new Error(`字段 ${field} 的类型是 ${type}：${op} 只接受数值字段（字符串求和/平均没有意义，本包直接拒绝）`)
        error.code = 'type_error'
        error.hint = '要统计文本，用 count；要统计数值，请先把该列清洗成统一数值'
        throw error
      }
      if ((op === 'min' || op === 'max') && !isOrderedType(type)) {
        const error = new Error(`字段 ${field} 的类型是 ${type}：${op} 只接受数值 / 日期 / 字符串字段（mixed 与 boolean 不排序）`)
        error.code = 'type_error'
        throw error
      }
    }
    return { name: item?.name ? String(item.name) : field === null ? op : `${op}_${field}`, op, field }
  })

  return {
    groupBy,
    metrics,
    limit: raw.limit,
    where: raw.where ?? null,
  }
}

/**
 * 算一个指标。
 * @param {Array<object>} rows 组内行
 * @param {object} metric 指标定义
 * @param {string} type 字段类型
 * @returns {{value:number|string|null, n:number}} 结果
 */
export function computeMetric(rows, metric, type) {
  if (metric.op === 'count') {
    if (metric.field === null) return { value: rows.length, n: rows.length }
    let n = 0
    for (const row of rows) if (coerceForType(row?.[metric.field], type).ok) n += 1
    return { value: n, n }
  }

  // 同时保留「比较用的规整值」与「原始值」：min / max 按规整值比较，但回填原始值
  // （否则日期列会显示成 2024-01-05T00:00:00，等于把用户的写法改掉了）
  const values = []
  for (const row of rows) {
    const coerced = coerceForType(row?.[metric.field], type)
    if (coerced.ok) values.push({ raw: row?.[metric.field], value: coerced.value })
  }
  const n = values.length
  if (n === 0) return { value: null, n: 0 }

  if (metric.op === 'sum') {
    const total = values.reduce((sum, item) => sum + Number(item.value), 0)
    return { value: Math.round(total * 1e6) / 1e6, n }
  }
  if (metric.op === 'avg') {
    const total = values.reduce((sum, item) => sum + Number(item.value), 0)
    return { value: Math.round((total / n) * 1e6) / 1e6, n }
  }
  const extreme = values.reduce((best, item) => {
    const smaller = item.value < best.value
    const larger = item.value > best.value
    return metric.op === 'min' ? (smaller ? item : best) : (larger ? item : best)
  })
  return { value: extreme.raw, n }
}

/**
 * 执行聚合。
 * @param {object} params 参数
 * @param {Array<object>} params.rows 行（已按 where 过滤）
 * @param {Record<string,string>} params.fieldTypes 字段类型
 * @param {object} params.plan normalizeAggregate 的结果
 * @returns {object} 聚合结果
 */
export function runAggregate({ rows, fieldTypes, plan }) {
  const groups = new Map()
  if (plan.groupBy.length === 0) {
    // 不分组 = 所有行都进同一组（key 为空对象）
    groups.set('__all__', { key: {}, rows: rows.slice() })
  } else {
    for (const row of rows) {
      const keyValues = {}
      for (const field of plan.groupBy) keyValues[field] = row?.[field] ?? null
      const key = JSON.stringify(keyValues)
      if (!groups.has(key)) groups.set(key, { key: keyValues, rows: [] })
      groups.get(key).rows.push(row)
    }
  }

  const output = []
  for (const group of groups.values()) {
    const metrics = {}
    for (const metric of plan.metrics) {
      const type = metric.field === null ? 'string' : fieldTypes[metric.field] ?? 'string'
      metrics[metric.name] = computeMetric(group.rows, metric, type)
    }
    output.push({ key: group.key, rowCount: group.rows.length, metrics })
  }

  // 组按第一个 groupBy 字段升序（空值最后），保证结果稳定可复查
  const firstField = plan.groupBy[0]
  output.sort((left, right) => {
    if (!firstField) return 0
    const a = left.key[firstField]
    const b = right.key[firstField]
    if (a === null || a === undefined) return 1
    if (b === null || b === undefined) return -1
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
  })

  return {
    groups: output,
    groupCount: output.length,
    totalRows: rows.length,
    metrics: plan.metrics.map((metric) => metric.name),
    groupBy: plan.groupBy,
  }
}
