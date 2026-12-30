/**
 * 结果 → 文本：给模型看的（工具 render）与给人看的（CLI）是同一段。
 *
 * 排序原则：结论先行 → 要点表 → 明细 → 局限；`fix-plan` 每条都标风险等级，
 * 因为「照着跑命令」是这个插件唯一可能伤到人的地方。
 */

/**
 * 字节数转人话。
 * @param {number|null|undefined} bytes 字节
 * @returns {string} 人类可读体积
 */
export function humanBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index++
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}

/**
 * 渲染任意动作的结果。
 * @param {object} report 结果
 * @param {{detail?:'brief'|'full'}} [options] 渲染选项
 * @returns {string} 文本
 */
export function renderReport(report, options = {}) {
  const full = (options.detail ?? 'full') === 'full'
  const lines = []
  lines.push(`npm-dep-audit ${report.version ?? ''}`.trim() + ` · ${report.action} · ${report.root}`)

  if (report.error) {
    lines.push(`✗ ${report.error.message}`)
    return lines.join('\n')
  }

  if (report.summary) {
    lines.push('')
    lines.push(`【结论】${report.summary}`)
  }

  switch (report.action) {
    case 'why': renderWhy(lines, report, full); break
    case 'dupes': renderDupes(lines, report, full); break
    case 'conflicts': renderConflicts(lines, report, full); break
    case 'fix-plan': renderFixPlan(lines, report, full); break
    default: lines.push('（未知动作）')
  }

  if (report.notes && report.notes.length > 0 && full) {
    lines.push('')
    lines.push('【说明】')
    for (const note of report.notes) lines.push(`- ${note}`)
  }
  if (report.truncated && (report.truncated.packages || report.truncated.depth || report.truncated.sizes)) {
    lines.push('')
    lines.push('⚠ 扫描被上限截断（包数/深度/体积），结论可能不完整；用更大的 maxPackages 重跑。')
  }
  if (full && report.readOnly) lines.push('\n只读：本工具不改任何文件、不跑 install、不删东西。')

  return lines.join('\n')
}

/**
 * why 的渲染。
 * @param {string[]} lines 输出行
 * @param {object} report 结果
 * @param {boolean} full 是否完整
 * @returns {void}
 */
function renderWhy(lines, report, full) {
  lines.push('')
  lines.push(`【${report.package}】`)
  lines.push(report.explanation)
  if (!report.found) return

  lines.push('')
  lines.push(`副本 ${report.copyCount} 份 ｜ 版本 ${report.versions.join(' / ') || '(未知)'}`)
  for (const copy of report.copies) {
    lines.push(`- ${copy.version ?? '(无版本)'}  ${copy.path}  ${copy.sizeHuman}${copy.symlinked ? '  (符号链接)' : ''}`)
    for (const who of copy.requiredBy.slice(0, full ? 10 : 3)) {
      lines.push(`    被 ${who.from}@${who.fromVersion ?? '?'} 依赖（${who.kind}: ${who.spec}）`)
    }
    if (copy.requiredBy.length > (full ? 10 : 3)) {
      lines.push(`    …还有 ${copy.requiredBy.length - (full ? 10 : 3)} 处依赖`)
    }
  }
  if (report.projectDeclaration.length > 0) {
    lines.push('')
    lines.push(`项目 package.json 声明：${report.projectDeclaration.map((item) => `${item.kind}: ${item.spec}`).join('、')}`)
  }
  if (report.reconcilable) {
    lines.push(report.reconcilable.reconcilable
      ? `可统一到单个版本：${report.reconcilable.version}`
      : `区间无交集：${report.reconcilable.reason}`)
  }
}

/**
 * dupes 的渲染。
 * @param {string[]} lines 输出行
 * @param {object} report 结果
 * @param {boolean} full 是否完整
 * @returns {void}
 */
function renderDupes(lines, report, full) {
  if (report.groups.length === 0) return
  lines.push('')
  lines.push(`重复组 ${report.duplicateGroups} 个 ｜ 多出 ${report.extraCopies} 份 ｜ 可回收 ${report.wastedHuman}`)
  for (const group of report.groups) {
    lines.push('')
    lines.push(`- ${group.name}：${group.copyCount} 份 ｜ 版本 ${group.versions.join(' / ') || '(未知)'} ｜ 可回收 ${group.wastedHuman}`)
    for (const copy of group.copies) {
      lines.push(`    ${copy.version ?? '(无版本)'}  ${copy.path}  ${copy.sizeHuman}${copy.sizeApprox ? '+' : ''}`)
      if (full) {
        for (const who of copy.requiredBy.slice(0, 4)) {
          lines.push(`      被 ${who.from}@${who.fromVersion ?? '?'} 依赖（${who.spec}）`)
        }
      }
    }
    if (group.reconcilable.reconcilable) lines.push(`    → 可以统一到 ${group.reconcilable.version}`)
  }
}

/**
 * conflicts 的渲染。
 * @param {string[]} lines 输出行
 * @param {object} report 结果
 * @param {boolean} full 是否完整
 * @returns {void}
 */
function renderConflicts(lines, report, full) {
  lines.push('')
  lines.push(`错误 ${report.counts.error} ｜ 警告 ${report.counts.warn} ｜ 信息 ${report.counts.info} ｜ 未判定 ${report.unevaluated} ｜ 可选 peer 缺失 ${report.optionalMissing}`)
  if (report.issues.length === 0) return

  const marks = { error: '✗', warn: '!', info: '·' }
  for (const issue of report.issues) {
    if (!full && issue.severity === 'info' && issue.kind !== 'peer-optional-missing' && issue.kind !== 'peer-unevaluated') continue
    lines.push(`${marks[issue.severity] ?? '-'} [${issue.kind}] ${issue.message}`)
  }
}

/**
 * fix-plan 的渲染。
 * @param {string[]} lines 输出行
 * @param {object} report 结果
 * @param {boolean} full 是否完整
 * @returns {void}
 */
function renderFixPlan(lines, report, full) {
  lines.push('')
  lines.push('⚠ 以下命令只是建议，本工具不会执行它们。')
  for (const item of report.items) {
    lines.push('')
    lines.push(`- [优先级 ${item.priority} · 风险 ${item.risk}] ${item.kind}${item.target ? ` → ${item.target}` : ''}`)
    lines.push(`  ${item.why}`)
    for (const command of item.commands) lines.push(`  $ ${command}`)
    if (item.edit && full) {
      lines.push('  需要在 package.json 里加：')
      lines.push(`  ${JSON.stringify(item.edit.packageJson, null, 2).split('\n').join('\n  ')}`)
    }
  }
  if (report.skipped.length > 0 && full) {
    lines.push('')
    lines.push('【跳过】')
    for (const skip of report.skipped) lines.push(`- ${skip.kind}: ${skip.reason}`)
  }
}

/**
 * 单行 JSON。
 * @param {object} report 结果
 * @returns {string} JSON 文本
 */
export function renderJson(report) {
  return JSON.stringify(report, null, 2)
}
