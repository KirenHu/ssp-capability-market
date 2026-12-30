/**
 * 渲染层：一份给人/给模型看的文本，一份纯 JSON。
 * 表格用「中英混排对齐」的方式打印；结论在前、细节在后、局限必带。
 */

import { displayValue } from './types.mjs'

/**
 * 按显示宽度补空格（中文算 2 格）。
 * @param {string} text 文本
 * @param {number} width 目标宽度
 * @returns {string} 补齐文本
 */
export function padDisplay(text, width) {
  const displayWidth = (input) => [...String(input)].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
  const current = displayWidth(text)
  return current >= width ? String(text) : `${text}${' '.repeat(width - current)}`
}

/**
 * 数字千分位。
 * @param {number|null|undefined} value 数字
 * @returns {string} 文本
 */
export function thousands(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'null'
  return Number.isInteger(value) ? value.toLocaleString('en-US') : String(value)
}

/**
 * 画表格（字段 + 行）。
 * @param {Array<object>} rows 行
 * @param {string[]} fields 字段
 * @param {number} [limit] 最多渲染几行
 * @returns {string[]} 文本行
 */
export function renderRows(rows, fields, limit = 20) {
  if (fields.length === 0) return ['(没有列)']
  const sample = rows.slice(0, limit)
  const widths = fields.map((field) => Math.max(displayWidthOf(field), ...sample.map((row) => displayWidthOf(displayValue(row?.[field])))))
  const line = (cells) => cells.map((cell, index) => padDisplay(String(cell), widths[index])).join('  ')
  const lines = [line(fields)]
  for (const row of sample) lines.push(line(fields.map((field) => displayValue(row?.[field]))))
  if (rows.length > limit) lines.push(`… 还有 ${rows.length - limit} 行（用 --json 取全量）`)
  return lines
}

/**
 * 字符串显示宽度。
 * @param {string} text 文本
 * @returns {number} 宽度
 */
function displayWidthOf(text) {
  return [...String(text)].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
}

/**
 * 渲染 ingest 报告。
 * @param {object} result 结果
 * @returns {string} 文本
 */
export function renderIngest(result) {
  const lines = []
  lines.push(`json-tabular-store ${result.version} · ingest · 表 ${result.table}`)
  lines.push(`  ${result.rowCount} 行 × ${result.columnCount} 列 · 来源 ${result.source}（${result.format}） · 落盘 ${result.dataDir}`)
  lines.push(`  主键 ${result.primaryKey ?? '(未声明)'} · 类型落库 ${result.coerceTypes ? '开（数值/布尔转原生）' : '关（全字符串）'}`)
  lines.push('')
  lines.push(`  ${padDisplay('字段', 18)}${padDisplay('类型', 30)}${padDisplay('空值', 8)}去重值`)
  for (const field of result.fields) {
    lines.push(`  ${padDisplay(field.name, 18)}${padDisplay(field.typeLabel, 30)}${padDisplay(String(field.emptyCount), 8)}${field.distinct}`)
  }
  if (result.warnings.length > 0) {
    lines.push('')
    lines.push('  输入警告：')
    for (const warning of result.warnings) lines.push(`    · ${warning}`)
  }
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 query 报告。
 * @param {object} result 结果
 * @returns {string} 文本
 */
export function renderQuery(result) {
  const lines = []
  lines.push(`json-tabular-store ${result.version} · query · 表 ${result.table}`)
  lines.push(`  命中 ${result.total} 行，返回 ${result.returned} 行${result.truncated ? '（被 limit 截断）' : ''} · skippedRows ${result.skippedRows}${result.skippedRows > 0 ? `（空 ${result.skipped.empty} / mixed ${result.skipped.mixed} / 类型不符 ${result.skipped.typeMismatch} / 不可排序 ${result.skipped.nonComparable}）` : ''}`)
  lines.push('')
  lines.push(...renderRows(result.rows, result.fields))
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 aggregate 报告。
 * @param {object} result 结果
 * @returns {string} 文本
 */
export function renderAggregate(result) {
  const lines = []
  lines.push(`json-tabular-store ${result.version} · aggregate · 表 ${result.table}`)
  lines.push(`  分组 ${result.groupBy.length === 0 ? '(不分组)' : result.groupBy.join(' + ')} · ${result.groupCount} 组 · 覆盖 ${result.totalRows} 行`)
  lines.push('')
  const header = [
    ...result.groupBy.map((field) => field),
    'rowCount',
    ...result.metrics,
  ]
  const rows = result.groups.map((group) => {
    const row = {}
    for (const field of result.groupBy) row[field] = group.key?.[field]
    row.rowCount = group.rowCount
    for (const metric of result.metrics) {
      const item = group.metrics[metric]
      row[metric] = item.value === null ? `null (n=${item.n})` : `${item.value} (n=${item.n})`
    }
    return row
  })
  lines.push(...renderRows(rows, header))
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 join 报告。
 * @param {object} result 结果
 * @returns {string} 文本
 */
export function renderJoin(result) {
  const lines = []
  lines.push(`json-tabular-store ${result.version} · join · ${result.leftTable} ${result.how} ${result.rightTable}`)
  lines.push(`  key ${result.keys.left} ↔ ${result.keys.right}（${result.keys.typeConsistent ? '类型一致' : `类型不同：${result.keys.leftType} vs ${result.keys.rightType}`}）`)
  lines.push(`  命中 ${result.matchedRows} 行，返回 ${result.returned} 行${result.truncated ? '（被 limit 截断）' : ''} · 空 key 跳过 ${result.skipped.left} 行`)
  lines.push('')
  lines.push(...renderRows(result.rows, result.fields))
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 export 报告。
 * @param {object} result 结果
 * @returns {string} 文本
 */
export function renderExport(result) {
  const lines = []
  lines.push(`json-tabular-store ${result.version} · export · ${result.format.toUpperCase()}`)
  lines.push(`  ${result.rowCount} 行 · ${result.bytes} 字节 · ${result.written === null ? '内容在 JSON 的 content 里（未落盘）' : `已写入 ${result.written}`}`)
  if (result.preview) {
    lines.push('')
    lines.push('  预览：')
    for (const line of result.preview) lines.push(`    ${line}`)
  }
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 按 action 分发渲染。
 * @param {object} result runNoCodeDb 的返回值
 * @returns {string} 文本
 */
export function renderText(result) {
  if (result.action === 'ingest') return renderIngest(result)
  if (result.action === 'query') return renderQuery(result)
  if (result.action === 'aggregate') return renderAggregate(result)
  if (result.action === 'join') return renderJoin(result)
  if (result.action === 'export') return renderExport(result)
  return JSON.stringify(result, null, 2)
}

/**
 * 渲染纯 JSON。
 * @param {object} value 任意可序列化值
 * @returns {string} 缩进 JSON
 */
export function renderJson(value) {
  return JSON.stringify(value, null, 2)
}
