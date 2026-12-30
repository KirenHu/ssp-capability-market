/**
 * 快照：把一份 CSV/JSONL 变成**可复现**的结构化画像。
 *
 * 可复现的两层含义（都写进 README 了）：
 *   1) 同样内容 → 同样 hash：hash 只覆盖内容派生信息（文件 sha256 / 行数 / 字段画像 / 采样策略），
 *      **不含路径、不含时间戳**；JSON 一律键排序。
 *   2) 大文件采样也确定：>50k 行时「前 50k + 按内容 hash 做种子的随机 1000」，同内容同采样。
 */

import { parseCsv } from './csv.mjs'
import { parseJsonl } from './jsonl.mjs'
import { formatType, profileField, sampleValues } from './types.mjs'
import { canonicalJson, detectFormat, deterministicSample, readTextFile, sha256Hex } from './io.mjs'
import { DatasetInputError } from './errors.mjs'

/** 快照格式版本（改结构就改它）。 */
export const SNAPSHOT_FORMAT = 'tabular-dataset/snapshot@1'

/** 全量上限：超过它就开始采样。 */
export const FULL_ROW_LIMIT = 50000

/** 采样时额外取多少行（从余下部分确定性随机）。 */
export const SAMPLE_EXTRA = 1000

/** 每个字段存几个样例值（diff 的「样例漂移」靠它）。 */
export const SAMPLE_VALUES_PER_FIELD = 5

/** 样例值最大长度（长值截断）。 */
export const SAMPLE_MAX_LENGTH = 60

/**
 * 建一份快照。
 * @param {{path:string, format?:string}} input 输入
 * @returns {object} 快照（纯 JSON，可直接落盘）
 */
export function buildSnapshot(input) {
  const file = readTextFile(input.path)
  const format = detectFormat(file.path, input.format)
  return buildSnapshotFromText({
    text: file.text,
    path: file.path,
    bytes: file.bytes,
    fileSha256: file.sha256,
    format,
  })
}

/**
 * 从已读入的文本建快照（CLI/工具与测试共用）。
 * @param {{text:string, path:string, bytes?:number, fileSha256?:string, format:string}} input 输入
 * @returns {object} 快照
 */
export function buildSnapshotFromText(input) {
  const text = String(input.text ?? '')
  const format = input.format
  const fileSha256 = input.fileSha256 ?? sha256Hex(text)
  const bytes = input.bytes ?? Buffer.byteLength(text, 'utf8')
  const delimiter = format === 'tsv' ? '\t' : ','
  const parser = format === 'jsonl' ? parseJsonl : (source, options) => parseCsv(source, { ...options, delimiter })
  const parserOptions = (keep) => (format === 'jsonl' ? { keep } : { keep, delimiter })

  // 第一遍：只数行（不保留任何行），顺便把解析错误暴露出来
  const counted = parser(text, parserOptions(() => false))
  const rowCount = counted.rowCount

  // 采样：>50k 时前 50k 全留 + 余下按内容 hash 确定性抽 1000
  const sampled = rowCount > FULL_ROW_LIMIT
  let sampling = null
  let sampledIndices = []
  if (sampled) {
    const remaining = rowCount - FULL_ROW_LIMIT
    sampledIndices = deterministicSample(fileSha256, remaining, SAMPLE_EXTRA).map((index) => index + FULL_ROW_LIMIT)
    const picked = new Set(sampledIndices)
    sampling = {
      strategy: `前 ${FULL_ROW_LIMIT} 行 + 余下按内容 sha256 作种子随机抽 ${SAMPLE_EXTRA} 行`,
      fullRowLimit: FULL_ROW_LIMIT,
      extraSample: SAMPLE_EXTRA,
      extraActual: sampledIndices.length,
      seed: fileSha256.slice(0, 12),
    }
  }

  // 第二遍：按采样规则保留行，建画像
  const keep = sampled ? (index) => index < FULL_ROW_LIMIT || sampledIndices.includes(index) : () => true
  const parsed = parser(text, parserOptions(keep))
  const rows = parsed.rows
  // 空文件（或只有 BOM）是**合法**输入：行数 0、字段 0，既不猜也不报错
  const fieldNames = format === 'jsonl' ? parsed.fields : parsed.header

  const fields = fieldNames.map((name, index) => {
    const values = format === 'jsonl' ? rows.map((row) => row[name]) : rows.map((row) => row[index])
    const profile = profileField(values)
    return {
      name,
      index,
      type: profile.type,
      typeLabel: formatType(profile),
      counts: profile.counts,
      distribution: profile.distribution,
      emptyCount: profile.emptyCount,
      emptyRatio: profile.emptyRatio,
      sample: sampleValues(values, { limit: SAMPLE_VALUES_PER_FIELD, maxLength: SAMPLE_MAX_LENGTH }),
    }
  })

  const body = {
    format: SNAPSHOT_FORMAT,
    tool: 'tabular_dataset_diff',
    source: {
      // 刻意**不放路径**：同一份内容换个文件名，hash 必须一样
      bytes,
      fileSha256,
      format,
    },
    rowCount,
    fieldCount: fields.length,
    empty: fieldNames.length === 0,
    sampled,
    sampling,
    profileBasis: sampled ? 'sampled' : 'full',
    profiledRows: rows.length,
    fields,
  }

  return { ...body, hash: sha256Hex(canonicalJson(body)) }
}

/**
 * 快照文件名：内容寻址（同输入 → 同文件名）。
 * @param {object} snapshot 快照
 * @returns {string} 文件名
 */
export function snapshotFileName(snapshot) {
  return `dataset-snapshot-${snapshot.hash.slice(0, 12)}.json`
}

/**
 * 判断一个 JSON 对象是不是本包产出的快照。
 * @param {unknown} value 值
 * @returns {boolean} 是否快照
 */
export function isSnapshot(value) {
  return Boolean(value && typeof value === 'object' && value.format === SNAPSHOT_FORMAT && Array.isArray(value.fields))
}

/**
 * 校验一个快照的结构（外部读进来的快照可能被改过）。
 * @param {unknown} value 值
 * @returns {object} 快照
 */
export function assertSnapshot(value) {
  if (!isSnapshot(value)) {
    throw new DatasetInputError('not_a_snapshot', '这个文件不是有效的表格数据集快照', {
      hint: `期望 format = "${SNAPSHOT_FORMAT}" 且带 fields 数组；用 action=snapshot 先生成一份`,
    })
  }
  return value
}
