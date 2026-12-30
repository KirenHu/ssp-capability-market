/**
 * 四个动作的编排：snapshot / diff / profile / export。
 *
 * 输出纪律：**源数据只读**；只有调用方显式给了输出目录/路径时才会写盘，且写盘一律原子写、
 * 文件名含内容哈希（同内容 → 同文件名，不会产出两份「看起来一样但其实不同」的快照）。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { DatasetInputError } from './errors.mjs'
import { atomicWrite, canonicalJson, detectFormat, readTextFile, sha256Hex } from './io.mjs'
import { assertSnapshot, buildSnapshot, buildSnapshotFromText, isSnapshot, snapshotFileName, SNAPSHOT_FORMAT } from './snapshot.mjs'
import { diffSnapshots } from './diff.mjs'

/** 包版本。 */
export const VERSION = '0.1.0'

/** 支持的动作。 */
export const ACTIONS = Object.freeze(['snapshot', 'diff', 'profile', 'export'])

/** 导出格式版本（别的工具按它判断能否消费）。 */
export const EXPORT_FORMAT = 'tabular-dataset/export@1'

/**
 * 从文件路径或内存对象拿一份快照。
 * @param {string|object} input 路径（快照 JSON 或数据文件）或快照对象
 * @param {{format?:string}} [options] 选项
 * @returns {object} 快照
 */
export function loadSnapshot(input, options = {}) {
  if (input && typeof input === 'object') return assertSnapshot(input)
  const path = String(input ?? '')
  if (path.length === 0) {
    throw new DatasetInputError('invalid_input', '缺少快照来源（路径或快照对象）')
  }
  const lower = path.toLowerCase()
  if (lower.endsWith('.json')) {
    // 可能是快照 JSON，也可能有人把 JSONL 存成 .json —— 先当快照试，失败给明确提示
    let parsed
    try {
      parsed = JSON.parse(readFileSync(resolve(path), 'utf8'))
    } catch (error) {
      throw new DatasetInputError('invalid_json', `读不了 JSON：${path}`, { hint: error instanceof Error ? error.message : String(error) })
    }
    if (isSnapshot(parsed)) return parsed
    throw new DatasetInputError('not_a_snapshot', `${path} 不是有效的表格数据集快照`, {
      hint: `期望的 format 是 "${SNAPSHOT_FORMAT}"；如果这是原始数据，请用 action=snapshot 先生成快照`,
    })
  }
  return buildSnapshot({ path, format: options.format })
}

/**
 * action=snapshot：建快照，并按需落盘（原子写 + 内容寻址文件名）。
 * @param {{file?:string, outDir?:string, format?:string}} [input] 输入
 * @returns {object} 报告
 */
export function snapshotAction(input = {}) {
  const file = requireFile(input)
  const snapshot = buildSnapshot({ path: file, format: input.format })
  const result = {
    ok: true,
    action: 'snapshot',
    version: VERSION,
    snapshot,
    outPath: null,
    notes: [],
  }
  if (typeof input.outDir === 'string' && input.outDir.trim().length > 0) {
    const outPath = join(resolve(input.outDir.trim()), snapshotFileName(snapshot))
    const written = atomicWrite(outPath, `${canonicalJson(snapshot)}\n`)
    result.outPath = written.path
    result.outBytes = written.bytes
    result.notes.push(`已原子写盘：${snapshotFileName(snapshot)}（文件名含内容哈希，同内容同文件名）`)
  } else {
    result.notes.push('没有给 outDir，所以只返回快照、不落盘（源数据始终只读）')
  }
  if (snapshot.sampled) {
    result.notes.push(`行数 ${snapshot.rowCount} > ${snapshot.sampling.fullRowLimit}，已采样：${snapshot.sampling.strategy}`)
  }
  if (snapshot.empty) result.notes.push('空数据集：0 行 0 字段（这不报错，但也没有画像可谈）')
  return result
}

/**
 * action=profile：单次画像（不落盘）。
 * @param {{file?:string, format?:string}} [input] 输入
 * @returns {object} 报告
 */
export function profileAction(input = {}) {
  const file = requireFile(input)
  const snapshot = buildSnapshot({ path: file, format: input.format })
  const notes = []
  if (snapshot.sampled) notes.push(`已采样（${snapshot.sampling.strategy}），画像基于 ${snapshot.profiledRows} 行而不是全部 ${snapshot.rowCount} 行`)
  if (snapshot.empty) notes.push('空数据集：0 行 0 字段')
  return {
    ok: true,
    action: 'profile',
    version: VERSION,
    snapshot,
    outPath: null,
    notes,
  }
}

/**
 * action=diff：两份快照/两份数据比差异。
 * @param {{before?:string|object, after?:string|object, format?:string, maxDrift?:number}} [input] 输入
 * @returns {object} 报告
 */
export function diffAction(input = {}) {
  if (input.before === undefined || input.before === null) {
    throw new DatasetInputError('invalid_input', 'diff 需要 before', { hint: '给快照 JSON 路径或原始数据文件路径' })
  }
  if (input.after === undefined || input.after === null) {
    throw new DatasetInputError('invalid_input', 'diff 需要 after', { hint: '给快照 JSON 路径或原始数据文件路径' })
  }
  const before = loadSnapshot(input.before, input)
  const after = loadSnapshot(input.after, input)
  const result = diffSnapshots(before, after, { maxDrift: input.maxDrift })
  return {
    ok: true,
    action: 'diff',
    version: VERSION,
    ...result,
    before: { hash: before.hash, rowCount: before.rowCount, fieldCount: before.fieldCount, sampled: before.sampled === true },
    after: { hash: after.hash, rowCount: after.rowCount, fieldCount: after.fieldCount, sampled: after.sampled === true },
    notes: [
      ...result.notes,
      '四类变化分别是：行数（rowDelta）、字段增删（fields）、类型变化（typeChanges）、样例漂移（sampleDrift）',
    ],
  }
}

/**
 * action=export：导出成 JSON 摘要，供别的工具消费。
 * @param {{file?:string, format?:string, out?:string}} [input] 输入
 * @returns {object} 报告
 */
export function exportAction(input = {}) {
  const file = requireFile(input)
  const snapshot = buildSnapshot({ path: file, format: input.format })
  const payload = buildExport(snapshot)
  const result = {
    ok: true,
    action: 'export',
    version: VERSION,
    export: payload,
    outPath: null,
    notes: [],
  }
  if (typeof input.out === 'string' && input.out.trim().length > 0) {
    const written = atomicWrite(resolve(input.out.trim()), `${canonicalJson(payload)}\n`)
    result.outPath = written.path
    result.outBytes = written.bytes
    result.notes.push('已原子写盘（先写临时文件再 rename，避免半截 JSON）')
  } else {
    result.notes.push('没有给 out，所以只返回导出对象、不落盘')
  }
  return result
}

/**
 * 组装导出结构（别的工具只依赖这个形状）。
 * @param {object} snapshot 快照
 * @returns {object} 导出对象
 */
export function buildExport(snapshot) {
  const summary = {
    rowCount: snapshot.rowCount,
    fieldCount: snapshot.fieldCount,
    sampled: snapshot.sampled === true,
    profileBasis: snapshot.profileBasis,
    empty: snapshot.empty === true,
    sourceFormat: snapshot.source.format,
    sourceBytes: snapshot.source.bytes,
    sourceSha256: snapshot.source.fileSha256,
    typeCounts: countTypes(snapshot.fields),
    mixedFields: snapshot.fields.filter((field) => field.type === 'mixed').map((field) => ({ name: field.name, typeLabel: field.typeLabel })),
  }
  return {
    format: EXPORT_FORMAT,
    tool: 'tabular_dataset_diff',
    version: VERSION,
    exportId: snapshot.hash.slice(0, 16),
    snapshotHash: snapshot.hash,
    summary,
    fields: snapshot.fields.map((field) => ({
      name: field.name,
      type: field.type,
      typeLabel: field.typeLabel,
      emptyRatio: field.emptyRatio,
      distribution: field.distribution,
      // samples 带 hash：别的工具去重/比对时不要只看被截断的 preview
      samples: field.sample.map((entry) => ({ preview: entry.preview, hash: entry.hash })),
    })),
  }
}

/**
 * 统计各类型字段数。
 * @param {Array<object>} fields 字段
 * @returns {Record<string, number>} 计数
 */
function countTypes(fields) {
  const counts = {}
  for (const field of fields) counts[field.type] = (counts[field.type] ?? 0) + 1
  return counts
}

/**
 * 取必填的 file 参数并给出人话错误。
 * @param {{file?:string}} input 输入
 * @returns {string} 路径
 */
function requireFile(input) {
  const file = String(input.file ?? '').trim()
  if (file.length === 0) {
    throw new DatasetInputError('invalid_input', '缺少 file（数据集文件路径）', { hint: '支持 .csv / .tsv / .jsonl' })
  }
  return file
}

export { buildSnapshot, buildSnapshotFromText, detectFormat, readTextFile, sha256Hex }
