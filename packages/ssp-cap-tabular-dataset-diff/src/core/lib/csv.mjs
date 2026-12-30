/**
 * CSV（RFC 4180）解析：引号内的逗号/换行、`""` 转义、BOM、CRLF 都要认；
 * 解析失败**必须给行号**，绝不猜（宁可不给结论，也不给错结论）。
 *
 * 只解析，不做类型推断——类型是 types.mjs 的事。
 */

import { ParseError } from './errors.mjs'

export { ParseError }

/**
 * 解析 CSV。
 * @param {string} text 原始文本
 * @param {{delimiter?:string, keep?:(index:number)=>boolean}} [options] 选项
 *   keep：只保留满足条件的记录（用于大文件采样），计数仍然全量
 * @returns {{header:string[], rowCount:number, rows:string[][], recordLines:number[]}} 解析结果
 */
export function parseCsv(text, options = {}) {
  const delimiter = options.delimiter ?? ','
  const keep = options.keep ?? (() => true)
  const source = stripBom(String(text ?? ''))

  let header = null
  let rowCount = 0
  const rows = []
  const recordLines = []

  const field = []
  let record = []
  let inQuotes = false
  let line = 1
  let recordStartLine = 1
  let column = 0
  let started = false // 当前记录是否已经有内容（区分空行与空字段）

  /**
   * 结束一个字段。
   * @returns {void}
   */
  const endField = () => {
    record.push(field.join(''))
    field.length = 0
    column += 1
  }

  /**
   * 结束一条记录。
   * @returns {void}
   */
  const endRecord = () => {
    endField()
    // 完全空行（单个空字段）跳过，但保留行号推进
    const isBlank = record.length === 1 && record[0] === ''
    if (!isBlank) {
      if (header === null) {
        header = record
        const seen = new Map()
        header.forEach((name, index) => {
          if (name === '') {
            throw new ParseError('empty_header', `第 ${recordStartLine} 行的第 ${index + 1} 列表头是空的`, {
              line: recordStartLine,
              column: index + 1,
              hint: '表头不能为空；空列名会让字段画像无法定位',
            })
          }
          if (seen.has(name)) {
            throw new ParseError('duplicate_header', `表头「${name}」重复出现（第 ${seen.get(name) + 1} 列与第 ${index + 1} 列）`, {
              line: recordStartLine,
              column: index + 1,
              hint: '重名表头没法区分字段，请先改名',
            })
          }
          seen.set(name, index)
        })
      } else {
        if (record.length !== header.length) {
          throw new ParseError(
            'column_count_mismatch',
            `第 ${recordStartLine} 行有 ${record.length} 列，但表头是 ${header.length} 列`,
            { line: recordStartLine, hint: '列数对不齐不猜：补全或删掉这一行后再跑' },
          )
        }
        if (keep(rowCount)) {
          rows.push(record)
          recordLines.push(recordStartLine)
        }
        rowCount += 1
      }
    }
    record = []
    column = 0
    started = false
  }

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]

    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field.push('"')
          i += 1
          continue
        }
        inQuotes = false
        continue
      }
      if (ch === '\n') line += 1
      field.push(ch)
      continue
    }

    if (ch === '"') {
      // 只有字段开头才允许进入引号模式（"a"b 这种坏格式会被当普通字符）
      if (field.length === 0 && record.length === column) {
        inQuotes = true
        started = true
        continue
      }
      field.push(ch)
      continue
    }

    if (ch === delimiter) {
      endField()
      started = true
      continue
    }

    if (ch === '\r') {
      // CRLF 或裸 CR 都当行尾
      if (source[i + 1] === '\n') i += 1
      endRecord()
      line += 1
      recordStartLine = line
      continue
    }

    if (ch === '\n') {
      endRecord()
      line += 1
      recordStartLine = line
      continue
    }

    field.push(ch)
    started = true
  }

  if (inQuotes) {
    throw new ParseError('unclosed_quote', `第 ${recordStartLine} 行开始的引号没有闭合`, {
      line: recordStartLine,
      hint: '引号内的逗号与换行会被当成一个字段；漏一个引号会让后面全乱',
    })
  }

  // 收尾：文件末尾没有换行时，仍要落下最后一条记录
  if (started || field.length > 0 || record.length > 0) endRecord()

  return { header: header ?? [], rowCount, rows, recordLines }
}

/**
 * 去掉 UTF-8 BOM（Excel 导出最常见）。
 * @param {string} text 文本
 * @returns {string} 去 BOM 的文本
 */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 把二维数组（含表头）拼成 CSV 文本（测试与 export 用；不做完整性校验）。
 * @param {string[]} header 表头
 * @param {string[][]} rows 行
 * @param {{delimiter?:string, eol?:string}} [options] 选项
 * @returns {string} CSV
 */
export function toCsv(header, rows, options = {}) {
  const delimiter = options.delimiter ?? ','
  const eol = options.eol ?? '\n'
  const escape = (value) => {
    const text = String(value ?? '')
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return [[...header], ...rows].map((row) => row.map(escape).join(delimiter)).join(eol)
}
