/**
 * 导出：把查询 / 聚合 / join 的结果序列化成 CSV 或 JSON。
 *
 * 两条规矩：
 * - **不写源文件**：只写调用方给的目标路径（或用 `content` 直接返回，让调用方自己决定落哪）；
 * - **原子写**：目标文件先写 `.tmp` 再 rename，半截文件不会留在磁盘上。
 */

import { toCsv } from './csv.mjs'
import { atomicWrite } from './store.mjs'

/** 支持的导出格式。 */
export const EXPORT_FORMATS = Object.freeze(['csv', 'json'])

/**
 * 序列化结果。
 * @param {object} params 参数
 * @param {Array<object>} params.rows 行
 * @param {string[]} params.columns 列顺序
 * @param {'csv'|'json'} params.format 格式
 * @param {string|null} [params.outFile] 目标路径（给了就落盘）
 * @param {boolean} [params.pretty] JSON 是否缩进（默认 true）
 * @returns {{format:string, content:string, bytes:number, written:string|null}} 导出结果
 */
export function exportRows({ rows, columns, format = 'csv', outFile = null, pretty = true }) {
  const kind = String(format).toLowerCase()
  if (!EXPORT_FORMATS.includes(kind)) {
    const error = new Error(`不支持的导出格式 ${JSON.stringify(format)}：只支持 ${EXPORT_FORMATS.join(' / ')}`)
    error.code = 'unsupported_format'
    throw error
  }
  const content = kind === 'csv'
    ? toCsv(rows, columns)
    : `${JSON.stringify(rows, null, pretty ? 2 : 0)}\n`
  const bytes = Buffer.byteLength(content, 'utf8')
  let written = null
  if (outFile !== null && outFile !== undefined && String(outFile).trim() !== '') {
    written = String(outFile)
    atomicWrite(written, content)
  }
  return { format: kind, content, bytes, written }
}
