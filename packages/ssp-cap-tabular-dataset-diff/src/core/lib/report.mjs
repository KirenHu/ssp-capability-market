/**
 * 文本报告：给人看；`--json` 走 renderJson（机器看同一份数据）。
 */

import { formatBytes } from './io.mjs'

/**
 * 公共头部：文件 / 格式 / 行数 / 字段数 / hash。
 * @param {object} snapshot 快照
 * @param {string} label 标签
 * @returns {string[]} 行
 */
function snapshotHeader(snapshot, label) {
  const lines = [
    `${label} · ${snapshot.source.format} · ${formatBytes(snapshot.source.bytes)}`,
    `  行数 ${snapshot.rowCount} · 字段 ${snapshot.fieldCount} · sha256 ${snapshot.hash.slice(0, 16)}…`,
  ]
  if (snapshot.sampled) {
    lines.push(`  ⚠ 已采样（sampled=true）：${snapshot.sampling.strategy}`)
    lines.push(`    画像基于 ${snapshot.profiledRows} 行（全量 ${snapshot.rowCount} 行）；种子 ${snapshot.sampling.seed}（内容 sha256 前 12 位）`)
  } else {
    lines.push('  全量画像（sampled=false，没有采样）')
  }
  if (snapshot.empty) lines.push('  空数据集：0 行 0 字段')
  return lines
}

/**
 * 字段画像表。
 * @param {object} snapshot 快照
 * @returns {string[]} 行
 */
function fieldLines(snapshot) {
  if (snapshot.fields.length === 0) return ['  （没有字段）']
  const lines = []
  for (const field of snapshot.fields) {
    const empty = field.emptyCount > 0 ? ` · 空 ${field.emptyCount}(${field.emptyRatio})` : ''
    lines.push(`  ${field.name}`)
    lines.push(`    类型 ${field.typeLabel}${empty}`)
    if (field.distribution.length > 0) {
      lines.push(`    分布 ${field.distribution.map((item) => `${item.type} ${item.count} 次(${item.ratio})`).join(' · ')}`)
    }
    if (field.sample.length > 0) lines.push(`    样例 ${field.sample.map((entry) => JSON.stringify(entry.preview ?? entry)).join(', ')}`)
  }
  return lines
}

/**
 * 渲染 snapshot / profile。
 * @param {object} report 报告
 * @returns {string} 文本
 */
export function renderSnapshot(report) {
  const snapshot = report.snapshot
  const lines = snapshotHeader(snapshot, report.action === 'profile' ? '数据集画像（不落盘）' : '数据集快照')
  lines.push('', '字段画像（保守推断，mixed 不归一）')
  lines.push(...fieldLines(snapshot))
  if (report.outPath) lines.push('', `已写：${report.outPath}`)
  for (const note of report.notes ?? []) lines.push(`· ${note}`)
  return lines.join('\n')
}

/**
 * 渲染 diff。
 * @param {object} report 报告
 * @returns {string} 文本
 */
export function renderDiff(report) {
  const lines = ['数据集 diff']
  lines.push(`  行数 ${report.rowDelta.before} → ${report.rowDelta.after}（${report.rowDelta.label}）`)
  lines.push(`  快照 ${report.before.hash.slice(0, 12)}… → ${report.after.hash.slice(0, 12)}…${report.hashPair.sameContent ? '（内容相同）' : ''}`)

  lines.push('')
  lines.push(`字段增删：新增 ${report.fields.added.length} · 删除 ${report.fields.removed.length} · 共有 ${report.fields.common}`)
  if (report.fields.added.length > 0) lines.push(`  + ${report.fields.added.join(', ')}`)
  if (report.fields.removed.length > 0) lines.push(`  - ${report.fields.removed.join(', ')}`)

  lines.push('')
  lines.push(`类型变化：${report.typeChanges.length} 个字段`)
  for (const change of report.typeChanges) {
    lines.push(`  ${change.field}: ${change.from} → ${change.to}`)
  }

  lines.push('')
  lines.push(`样例漂移：${report.sampleDrift.length} 个字段（每字段最多 5 个变化值，长值截断）`)
  for (const drift of report.sampleDrift) {
    const suffix = drift.truncated ? `（共 ${drift.changedCount} 个变化值，只列前 ${drift.added.length + drift.removed.length} 个）` : ''
    lines.push(`  ${drift.field}${suffix}`)
    if (drift.identicalPreview > 0) {
      lines.push(`    ⚠ 有 ${drift.identicalPreview} 个值确实变了，但截断后看起来一样（比对按内容哈希，不是按截断文本）`)
    }
    if (drift.added.length > 0) lines.push(`    + ${drift.added.map((value) => JSON.stringify(value)).join(', ')}`)
    if (drift.removed.length > 0) lines.push(`    - ${drift.removed.map((value) => JSON.stringify(value)).join(', ')}`)
  }

  if (report.sampling.anySampled) {
    lines.push('')
    lines.push('⚠ 采样提醒：任一侧是采样快照（>50k 行），差异只代表采样范围')
    lines.push(`  before: ${report.sampling.before.profileBasis}（${report.sampling.before.rowCount} 行）`)
    lines.push(`  after:  ${report.sampling.after.profileBasis}（${report.sampling.after.rowCount} 行）`)
  }

  if (!report.changed) lines.push('', '结论：两类快照没有差异（行数/字段/类型/样例都没变）')
  for (const note of report.notes ?? []) lines.push(`· ${note}`)
  return lines.join('\n')
}

/**
 * 渲染 export。
 * @param {object} report 报告
 * @returns {string} 文本
 */
export function renderExport(report) {
  const payload = report.export
  const s = payload.summary
  const lines = [
    `数据集导出（${payload.format}）`,
    `  exportId ${payload.exportId} · snapshot ${payload.snapshotHash.slice(0, 16)}…`,
    `  行数 ${s.rowCount} · 字段 ${s.fieldCount} · 采样 ${s.sampled ? '是' : '否'}（${s.profileBasis}）`,
    `  类型分布：${Object.entries(s.typeCounts).map(([type, count]) => `${type} ${count}`).join(' · ') || '（无字段）'}`,
  ]
  if (s.mixedFields.length > 0) {
    lines.push(`  mixed 字段 ${s.mixedFields.length} 个：${s.mixedFields.map((field) => `${field.name}（${field.typeLabel}）`).join(' · ')}`)
  }
  if (report.outPath) lines.push('', `已写：${report.outPath}`)
  for (const note of report.notes ?? []) lines.push(`· ${note}`)
  return lines.join('\n')
}

/**
 * 渲染 JSON。
 * @param {object} report 报告
 * @returns {string} JSON
 */
export function renderJson(report) {
  return JSON.stringify(report, null, 2)
}

/**
 * 按动作选渲染器。
 * @param {object} report 报告
 * @returns {string} 文本
 */
export function renderText(report) {
  switch (report.action) {
    case 'snapshot':
    case 'profile': return renderSnapshot(report)
    case 'diff': return renderDiff(report)
    case 'export': return renderExport(report)
    default: return JSON.stringify(report, null, 2)
  }
}
