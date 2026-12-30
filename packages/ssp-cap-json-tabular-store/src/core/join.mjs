/**
 * join：两张表按 key 连起来，**只支持 inner 与 left**（right / full / cross 明确报错，不假装支持）。
 *
 * 语义（写死）：
 * - 输出列名带前缀：`left.<字段>` / `right.<字段>`（别名可用 `leftAlias` / `rightAlias` 改），
 *   这样两张表有同名字段也不会互相覆盖；
 * - `inner`：只有两边 key 都命中的行；`left`：左表全保留，右表没命中的字段填 `null`；
 * - key 为空（null / '' / 空白）的行：不参与匹配，计入 `skipped.left` / `skipped.right`；
 * - 任一 key 字段是 `mixed` → `type_error`（混着数字和文本的列当不了连接键）；
 * - 两侧类型不同（如左 integer、右 string）：按规范化后的文本比，并把 `typeMismatch` 计数报出来，
 *   保证「能连上」但不会让你误以为类型一致；
 * - 一对多：右表多个匹配 → 左表这一行输出多行（这是 join 的正常语义，报告里给 `matches` 统计）。
 */

import { coerceForType, displayValue } from './types.mjs'

/** 支持的连接方式。 */
export const JOIN_KINDS = Object.freeze(['inner', 'left'])

/**
 * 规整 join 请求。
 * @param {object} raw 原始请求
 * @param {object} left 左表 {fields, fieldTypes}
 * @param {object} right 右表 {fields, fieldTypes}
 * @returns {object} 规整后的计划
 */
export function normalizeJoin(raw = {}, left = {}, right = {}) {
  const how = String(raw.how ?? raw.type ?? 'inner').toLowerCase()
  if (!JOIN_KINDS.includes(how)) {
    const error = new Error(`不支持的 join 方式 ${JSON.stringify(raw.how)}：只支持 ${JOIN_KINDS.join(' / ')}（不做 right / full / cross）`)
    error.code = 'unsupported_join'
    throw error
  }
  const leftKey = String(raw.leftKey ?? raw.leftField ?? '')
  const rightKey = String(raw.rightKey ?? raw.rightField ?? leftKey)
  for (const [side, field, table] of [['left', leftKey, left], ['right', rightKey, right]]) {
    if (!field) {
      const error = new Error(`${side}Key 不能为空（要指定用哪个字段连）`)
      error.code = 'invalid_join_key'
      throw error
    }
    if (!(table.fields ?? []).includes(field)) {
      const error = new Error(`${side}Key ${JSON.stringify(field)} 不在${side === 'left' ? '左' : '右'}表字段里：${(table.fields ?? []).join(', ')}`)
      error.code = 'unknown_field'
      throw error
    }
  }
  const leftType = left.fieldTypes?.[leftKey] ?? 'string'
  const rightType = right.fieldTypes?.[rightKey] ?? 'string'
  for (const [side, type] of [['left', leftType], ['right', rightType]]) {
    if (type === 'mixed') {
      const error = new Error(`${side}Key 字段类型是 mixed：混着数字与文本的列不能当连接键`)
      error.code = 'type_error'
      throw error
    }
  }

  const leftAlias = String(raw.leftAlias ?? 'left')
  const rightAlias = String(raw.rightAlias ?? 'right')
  const selectRaw = raw.select ?? null
  const leftFields = (left.fields ?? []).map((field) => `${leftAlias}.${field}`)
  const rightFields = (right.fields ?? []).map((field) => `${rightAlias}.${field}`)
  const available = [...leftFields, ...rightFields]
  let select = available
  if (Array.isArray(selectRaw) && selectRaw.length > 0) {
    for (const item of selectRaw) {
      if (!available.includes(item)) {
        const error = new Error(`select 里有不存在的列 ${JSON.stringify(item)}：可用列是 ${available.join(', ')}`)
        error.code = 'unknown_field'
        throw error
      }
    }
    select = selectRaw
  }

  return {
    how,
    leftKey,
    rightKey,
    leftAlias,
    rightAlias,
    leftType,
    rightType,
    select,
    limit: raw.limit,
    offset: raw.offset,
  }
}

/**
 * 执行 join。
 * @param {object} params 参数
 * @param {Array<object>} params.leftRows 左表行
 * @param {Array<object>} params.rightRows 右表行
 * @param {object} params.plan normalizeJoin 的结果
 * @returns {object} join 结果
 */
export function runJoin({ leftRows, rightRows, plan }) {
  const skipped = { left: 0, right: 0, typeMismatch: 0 }
  const index = new Map()
  for (const row of rightRows) {
    const coerced = coerceForType(row?.[plan.rightKey], plan.rightType)
    if (!coerced.ok) {
      skipped.right += 1
      continue
    }
    const key = String(coerced.value)
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(row)
  }

  const output = []
  for (const row of leftRows) {
    const coerced = coerceForType(row?.[plan.leftKey], plan.leftType)
    if (!coerced.ok) {
      skipped.left += 1
      continue
    }
    const key = String(coerced.value)
    const matches = index.get(key) ?? []
    if (plan.leftType !== plan.rightType && matches.length > 0) skipped.typeMismatch += 1
    if (matches.length === 0) {
      if (plan.how === 'left') output.push(buildRow(row, null, plan))
      continue
    }
    for (const right of matches) output.push(buildRow(row, right, plan))
  }

  const offset = Number(plan.offset ?? 0) || 0
  const limit = plan.limit === undefined || plan.limit === null ? 100 : Number(plan.limit)
  const page = output.slice(offset, offset + limit)

  return {
    rows: page,
    fields: plan.select,
    how: plan.how,
    matchedRows: output.length,
    returned: page.length,
    truncated: output.length > offset + page.length,
    skippedRows: skipped.left,
    skipped,
    keys: {
      left: `${plan.leftAlias}.${plan.leftKey}`,
      right: `${plan.rightAlias}.${plan.rightKey}`,
      leftType: plan.leftType,
      rightType: plan.rightType,
      typeConsistent: plan.leftType === plan.rightType,
    },
  }
}

/**
 * 拼一行输出（右表没命中时右列填 null）。
 * @param {object} left 左行
 * @param {object|null} right 右行或 null
 * @param {object} plan 计划
 * @returns {object} 输出行（只含 select 的列）
 */
function buildRow(left, right, plan) {
  const out = {}
  for (const column of plan.select) {
    const [alias, ...rest] = String(column).split('.')
    const field = rest.join('.')
    const source = alias === plan.leftAlias ? left : alias === plan.rightAlias ? right : null
    out[column] = source === null || source === undefined ? null : source?.[field] ?? null
  }
  return out
}

/**
 * 把 join 结果渲染成文本。
 * @param {object} result join 结果
 * @param {number} [limit] 最多渲染几行
 * @returns {string[]} 文本行
 */
export function renderJoinTable(result, limit = 12) {
  const fields = result.fields
  const widths = fields.map((field) => Math.max(field.length, ...result.rows.slice(0, limit).map((row) => displayValue(row?.[field]).length)))
  const line = (cells) => cells.map((cell, index) => String(cell).padEnd(widths[index])).join('  ')
  const lines = [line(fields)]
  for (const row of result.rows.slice(0, limit)) lines.push(line(fields.map((field) => displayValue(row?.[field]))))
  if (result.rows.length > limit) lines.push(`… 还有 ${result.rows.length - limit} 行`)
  return lines
}
