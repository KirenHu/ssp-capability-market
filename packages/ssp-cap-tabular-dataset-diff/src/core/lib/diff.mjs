/**
 * 两个快照的差异：四类变化各自定位。
 *
 *   1) 行数：`+12 / -3`
 *   2) 字段增删：给名字
 *   3) 类型变化：`from → to`（用 formatType，mixed 也会如实展示）
 *   4) 样例漂移：给前 5 个变化值，**长值截断**
 *
 * 采样是前提不是细节：任一侧 sampled=true 时，diff 只代表采样范围，必须写明。
 */

import { SAMPLE_MAX_LENGTH } from './snapshot.mjs'
import { asSampleEntry, truncateValue } from './types.mjs'

/** 每类最多报几个变化值。 */
export const MAX_DRIFT_VALUES = 5

/**
 * 比较两份快照。
 * @param {object} before 旧快照
 * @param {object} after 新快照
 * @param {{maxDrift?:number, maxLength?:number}} [options] 选项
 * @returns {object} 差异报告
 */
export function diffSnapshots(before, after, options = {}) {
  const maxDrift = options.maxDrift ?? MAX_DRIFT_VALUES
  const maxLength = options.maxLength ?? SAMPLE_MAX_LENGTH

  const beforeFields = new Map(before.fields.map((field) => [field.name, field]))
  const afterFields = new Map(after.fields.map((field) => [field.name, field]))

  const addedFields = [...afterFields.keys()].filter((name) => !beforeFields.has(name))
  const removedFields = [...beforeFields.keys()].filter((name) => !afterFields.has(name))
  const commonFields = [...beforeFields.keys()].filter((name) => afterFields.has(name))

  const typeChanges = []
  const sampleDrift = []

  for (const name of commonFields) {
    const oldField = beforeFields.get(name)
    const newField = afterFields.get(name)

    if (oldField.typeLabel !== newField.typeLabel) {
      typeChanges.push({
        field: name,
        from: oldField.typeLabel,
        to: newField.typeLabel,
        fromCounts: oldField.counts,
        toCounts: newField.counts,
      })
    }

    const drift = compareSamples(oldField.sample ?? [], newField.sample ?? [], maxDrift, maxLength)
    if (drift.changedCount > 0) sampleDrift.push({ field: name, ...drift })
  }

  const rowDeltaTime = after.rowCount - before.rowCount
  const sampling = {
    before: { sampled: before.sampled === true, profileBasis: before.profileBasis ?? 'full', rowCount: before.rowCount },
    after: { sampled: after.sampled === true, profileBasis: after.profileBasis ?? 'full', rowCount: after.rowCount },
    anySampled: before.sampled === true || after.sampled === true,
  }

  const notes = []
  if (sampling.anySampled) {
    notes.push('任一侧是采样快照（>50k 行），所以差异只代表采样范围，不代表全部数据')
  }
  if (addedFields.length > 0 || removedFields.length > 0) {
    notes.push('字段增删会让对应字段的样例漂移不再可比（新字段没有旧样例）')
  }

  const changed = rowDeltaTime !== 0 || addedFields.length > 0 || removedFields.length > 0 || typeChanges.length > 0 || sampleDrift.length > 0

  return {
    changed,
    rowDelta: {
      before: before.rowCount,
      after: after.rowCount,
      delta: rowDeltaTime,
      label: formatDelta(rowDeltaTime),
    },
    fields: { added: addedFields, removed: removedFields, common: commonFields.length },
    typeChanges,
    sampleDrift,
    sampling,
    hashPair: { before: before.hash, after: after.hash, sameContent: before.hash === after.hash },
    notes,
  }
}

/**
 * 行数变化的符号标签。
 * @param {number} delta 差值
 * @returns {string} `+12` / `-3` / `0`
 */
export function formatDelta(delta) {
  if (delta > 0) return `+${delta}`
  if (delta < 0) return String(delta)
  return '0'
}

/**
 * 比较两个字段的样例列表：**判等用内容哈希，显示用截断 preview**。
 *
 * 这样「改在第 60 个字符之后」也不会被漏报：preview 看起来一样，但 hash 不同，
 * 会在 identicalPreview 里单独计数并提示「值变了，只是被截断看成一样」。
 * @param {Array<{preview:string,hash:string}|string>} beforeSamples 旧样例
 * @param {Array<{preview:string,hash:string}|string>} afterSamples 新样例
 * @param {number} limit 最多报几个变化值
 * @param {number} maxLength 单值最大长度（对 preview 再截一次，稳妥）
 * @returns {{added:string[], removed:string[], changedCount:number, truncated:boolean, identicalPreview:number}} 结果
 */
export function compareSamples(beforeSamples, afterSamples, limit, maxLength) {
  const before = (beforeSamples ?? []).map(asSampleEntry)
  const after = (afterSamples ?? []).map(asSampleEntry)
  const beforeHashes = new Set(before.map((entry) => entry.hash))
  const afterHashes = new Set(after.map((entry) => entry.hash))

  const addedEntries = after.filter((entry) => !beforeHashes.has(entry.hash))
  const removedEntries = before.filter((entry) => !afterHashes.has(entry.hash))
  const added = addedEntries.map((entry) => truncateValue(entry.preview, maxLength))
  const removed = removedEntries.map((entry) => truncateValue(entry.preview, maxLength))

  // preview 相同但 hash 不同 = 值确实变了，只是被截断看成一样（最容易被误读成「没变」）
  const removedPreviews = new Set(removed)
  const addedPreviews = new Set(added)
  const identicalPreview = addedEntries.filter((entry) => removedPreviews.has(truncateValue(entry.preview, maxLength))).length
    + removedEntries.filter((entry) => addedPreviews.has(truncateValue(entry.preview, maxLength))).length

  const changedCount = added.length + removed.length
  const budget = Math.max(0, limit)
  const addedShown = added.slice(0, budget)
  const removedShown = removed.slice(0, Math.max(0, budget - addedShown.length))
  return {
    added: addedShown,
    removed: removedShown,
    changedCount,
    truncated: changedCount > addedShown.length + removedShown.length,
    identicalPreview,
  }
}
