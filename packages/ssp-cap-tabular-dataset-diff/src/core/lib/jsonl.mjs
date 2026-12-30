/**
 * JSONL / NDJSON 解析：一行一个 JSON 对象。
 *
 * 纪律同 CSV：坏行**必须给行号**，不跳过、不猜。空行忽略（不算记录）。
 * 字段名按「首次出现顺序」收集（全量扫，采样只影响画像不影响字段清单）。
 */

import { ParseError } from './errors.mjs'
import { stripBom } from './csv.mjs'

/**
 * 解析 JSONL。
 * @param {string} text 原始文本
 * @param {{keep?:(index:number)=>boolean}} [options] 选项（keep 用于大文件采样）
 * @returns {{fields:string[], rowCount:number, rows:object[], recordLines:number[]}} 解析结果
 */
export function parseJsonl(text, options = {}) {
  const keep = options.keep ?? (() => true)
  const source = stripBom(String(text ?? ''))
  const lines = source.split(/\r\n|\n|\r/)
  const fields = []
  const seen = new Set()
  const rows = []
  const recordLines = []
  let rowCount = 0

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]
    const line = index + 1
    if (raw.trim().length === 0) continue

    let value
    try {
      value = JSON.parse(raw)
    } catch (error) {
      throw new ParseError('invalid_json', `第 ${line} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, {
        line,
        hint: 'JSONL 要求一行一个完整 JSON；换行被写进字符串里会拆坏整行',
      })
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ParseError('not_an_object', `第 ${line} 行不是 JSON 对象（是 ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}）`, {
        line,
        hint: '每一行必须是一个对象，形如 {"a":1}；数组/标量行会让字段画像失效',
      })
    }

    for (const key of Object.keys(value)) {
      if (!seen.has(key)) {
        seen.add(key)
        fields.push(key)
      }
    }

    if (keep(rowCount)) {
      rows.push(value)
      recordLines.push(line)
    }
    rowCount += 1
  }

  return { fields, rowCount, rows, recordLines }
}
