/**
 * CSV 解析与输出：**自己写**（零依赖），只做「表格数据」需要的那部分 RFC 4180。
 *
 * 支持：双引号包裹、字段内的分隔符与换行、`""` 转义、CRLF、UTF-8 BOM、自定义分隔符。
 * 不支持（明确写进 README）：多行表头、合并单元格、Excel 公式、编码猜测（一律按 UTF-8 读）。
 *
 * 解析结果保留**原始字符串**：类型推断是下一层（`lib/types.mjs`）的事，
 * 这样「一行里有个 N/A」不会在读 CSV 的阶段就被悄悄洗成空值。
 */

import { displayValue } from './types.mjs'

/**
 * 解析 CSV 文本。
 * @param {string} text CSV 文本
 * @param {{delimiter?:string}} [options] 选项
 * @returns {{columns:string[], records:string[][], warnings:string[], delimiter:string}} 解析结果
 */
export function parseCsv(text, options = {}) {
  const delimiter = options.delimiter ?? ','
  if (delimiter.length !== 1) {
    const error = new Error(`CSV 分隔符必须是单个字符，收到 ${JSON.stringify(delimiter)}`)
    error.code = 'invalid_delimiter'
    throw error
  }
  const source = String(text ?? '').replace(/^\ufeff/, '')
  const warnings = []
  if (source.trim() === '') return { columns: [], records: [], warnings: ['CSV 是空的'], delimiter }

  const records = []
  let field = ''
  let row = []
  let inQuotes = false
  let index = 0
  let rowHadQuotes = false

  const pushField = () => {
    row.push(field)
    field = ''
  }
  const pushRow = () => {
    pushField()
    records.push(row)
    row = []
    rowHadQuotes = false
  }

  while (index < source.length) {
    const ch = source[index]
    if (inQuotes) {
      if (ch === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      field += ch
      index += 1
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
      rowHadQuotes = true
      index += 1
      continue
    }
    if (ch === delimiter) {
      pushField()
      index += 1
      continue
    }
    if (ch === '\r') {
      index += 1
      continue
    }
    if (ch === '\n') {
      pushRow()
      index += 1
      continue
    }
    field += ch
    index += 1
  }
  if (inQuotes) warnings.push('有未闭合的双引号：已按文件结尾结束该字段')
  if (field !== '' || row.length > 0) pushRow()

  const headerRow = records.shift() ?? []
  const columns = dedupeColumns(headerRow.map((name, position) => (name.trim() === '' ? `column_${position + 1}` : name.trim())), warnings)
  const dataRows = records.filter((cells) => !(cells.length === 1 && cells[0] === ''))
  const trimmed = dataRows.map((cells) => {
    if (cells.length < columns.length) {
      warnings.push(`有一行只有 ${cells.length} 列，已按空值补齐到 ${columns.length} 列`)
      return [...cells, ...Array(columns.length - cells.length).fill('')]
    }
    if (cells.length > columns.length) {
      warnings.push(`有一行有 ${cells.length} 列，多出的 ${cells.length - columns.length} 列已丢弃`)
      return cells.slice(0, columns.length)
    }
    return cells
  })
  return { columns, records: trimmed, warnings: [...new Set(warnings)], delimiter }
}

/**
 * 表头去重：重复列名加 `_2`、`_3` 后缀（否则后一列会覆盖前一列）。
 * @param {string[]} columns 列名
 * @param {string[]} warnings 警告收集器
 * @returns {string[]} 去重后的列名
 */
function dedupeColumns(columns, warnings) {
  const seen = new Map()
  return columns.map((name) => {
    const count = (seen.get(name) ?? 0) + 1
    seen.set(name, count)
    if (count === 1) return name
    warnings.push(`列名 ${JSON.stringify(name)} 重复，第 ${count} 个改名为 ${name}_${count}`)
    return `${name}_${count}`
  })
}

/**
 * 把行数组渲染成 CSV。
 * @param {Array<object>} rows 行（对象）
 * @param {string[]} columns 列顺序
 * @returns {string} CSV 文本
 */
export function toCsv(rows, columns) {
  const quote = (value) => {
    let text = displayValue(value)
    if (typeof value !== 'number' && (/^[=+@\t\r]/.test(text) || (/^-/.test(text) && !/^-\d+(?:\.\d+)?$/.test(text)))) {
      text = `'${text}`
    }
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  const lines = [columns.map(quote).join(',')]
  for (const row of rows) lines.push(columns.map((column) => quote(row?.[column])).join(','))
  return `${lines.join('\n')}\n`
}
