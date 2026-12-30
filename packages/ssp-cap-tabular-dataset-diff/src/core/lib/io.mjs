/**
 * 读写与确定性工具：读源文件（只读）、内容 sha256、规范化 JSON、原子写、可复现采样。
 *
 * 两条纪律：
 *   - **源数据只读**：readTextFile 只读不写，本文件也没有任何「改源文件」的路径；
 *   - **同样输入 → 同样字节**：JSON 一律走 canonicalJson（键排序），不放时间戳。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'

import { DatasetInputError } from './errors.mjs'

/** 支持的输入格式。 */
export const FORMATS = Object.freeze(['csv', 'tsv', 'jsonl'])

/**
 * 读一个文本文件，返回内容 + 字节数 + 内容 sha256。
 * @param {string} path 文件路径
 * @returns {{path:string, text:string, bytes:number, sha256:string}} 结果
 */
export function readTextFile(path) {
  const absolute = resolve(path)
  let stat
  try {
    stat = statSync(absolute)
  } catch (error) {
    const code = error?.code ?? ''
    if (code === 'ENOENT') {
      throw new DatasetInputError('file_not_found', `数据集文件不存在：${absolute}`, { hint: '检查路径；支持 .csv / .tsv / .jsonl' })
    }
    if (code === 'EISDIR') {
      throw new DatasetInputError('file_is_directory', `这是一个目录，不是数据文件：${absolute}`, { hint: '给具体文件路径' })
    }
    throw new DatasetInputError('file_unreadable', `读不了文件：${absolute}（${code || 'unknown'}）`)
  }
  if (!stat.isFile()) {
    throw new DatasetInputError('file_is_directory', `不是普通文件：${absolute}`)
  }
  let buffer
  try {
    buffer = readFileSync(absolute)
  } catch (error) {
    throw new DatasetInputError('file_unreadable', `读不了文件：${absolute}（${error?.code ?? 'unknown'}）`)
  }
  const text = buffer.toString('utf8')
  return { path: absolute, text, bytes: buffer.length, sha256: sha256Hex(buffer) }
}

/**
 * 计算 sha256（十六进制小写）。
 * @param {string|Buffer} data 数据
 * @returns {string} sha256
 */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * 规范化 JSON：对象键排序、缩进 2，保证同样内容 → 同样字节。
 * @param {unknown} value 值
 * @returns {string} JSON
 */
export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value), null, 2)
}

/**
 * 递归排序对象键（数组保持顺序）。
 * @param {unknown} value 值
 * @returns {unknown} 排序后的值
 */
export function sortKeys(value) {
  if (Array.isArray(value)) return value.map((item) => sortKeys(item))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key])
  return out
}

/**
 * 原子写：先写同目录的临时文件再 rename，避免半截文件被当成快照。
 * @param {string} path 目标路径
 * @param {string} content 内容
 * @returns {{path:string, bytes:number}} 结果
 */
export function atomicWrite(path, content) {
  const absolute = resolve(path)
  mkdirSync(dirname(absolute), { recursive: true })
  const tmp = `${absolute}.tmp-${process.pid}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, absolute)
  return { path: absolute, bytes: Buffer.byteLength(content, 'utf8') }
}

/**
 * 按扩展名判断格式（也可以用显式 format 覆盖）。
 * @param {string} path 路径
 * @param {string} [explicit] 显式格式
 * @returns {'csv'|'tsv'|'jsonl'} 格式
 */
export function detectFormat(path, explicit) {
  if (explicit) {
    const normalized = String(explicit).toLowerCase()
    if (!FORMATS.includes(normalized)) {
      throw new DatasetInputError('unsupported_format', `不支持的格式：${explicit}`, { hint: `只支持 ${FORMATS.join(' / ')}` })
    }
    return normalized
  }
  const ext = extname(path).toLowerCase()
  if (ext === '.csv') return 'csv'
  if (ext === '.tsv' || ext === '.tab') return 'tsv'
  if (ext === '.jsonl' || ext === '.ndjson' || ext === '.json-lines') return 'jsonl'
  throw new DatasetInputError('unknown_format', `认不出文件格式：${path}`, {
    hint: '支持 .csv / .tsv / .jsonl / .ndjson；其他格式请显式传 format',
  })
}

/**
 * 用「文件内容 hash」做种子的确定性采样器（mulberry32）。
 * 同一份输入 → 同一组索引 → 同样的快照（这是「采样也要可复现」的关键）。
 * @param {string} seedHex 种子（十六进制）
 * @param {number} total 候选总数
 * @param {number} count 要取几个
 * @returns {number[]} 升序索引
 */
export function deterministicSample(seedHex, total, count) {
  const wanted = Math.min(count, total)
  if (wanted <= 0) return []
  const seed = Number.parseInt(seedHex.slice(0, 8), 16) || 1
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const chosen = new Set()
  let guard = 0
  while (chosen.size < wanted && guard < wanted * 100 + 1000) {
    chosen.add(Math.floor(next() * total))
    guard += 1
  }
  // 极端情况下随机没铺满（比如 total 很小），顺序补足，保证条数确定
  for (let i = 0; chosen.size < wanted && i < total; i++) chosen.add(i)
  return [...chosen].sort((a, b) => a - b)
}

/**
 * 人话字节数。
 * @param {number} bytes 字节
 * @returns {string} 例如 `1.2 MB`
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
