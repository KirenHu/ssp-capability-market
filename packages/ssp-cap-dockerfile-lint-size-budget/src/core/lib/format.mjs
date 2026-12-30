/**
 * 报告渲染：第一行永远是结论（命中几条 / 估算多少 / 基础镜像认不认得）。
 */

/** verdict → 抬头。 */
const VERDICT_LABEL = Object.freeze({
  clean: 'Dockerfile 体检：未命中规则',
  findings: 'Dockerfile 体检：命中规则',
  no_dockerfile: 'Dockerfile 体检：没有 Dockerfile',
  unsupported: 'Dockerfile 体检：解析不了',
  within_budget: '体积预算：在预算内',
  over_budget: '体积预算：超预算',
  unknown_base: '体积预算：基础镜像未知',
  unknown_size: '体积预算：有未知贡献',
  known: '基础镜像：本地表里有',
  ok: '构建上下文：干净',
  missing_dockerignore: '构建上下文：没有 .dockerignore',
  risky_context: '构建上下文：大目录没忽略',
})

/** 严重度图标。 */
const SEVERITY_MARK = Object.freeze({ critical: '⛔', high: '✗', medium: '⚠', low: '·' })

/**
 * 按显示宽度补空格（中文算 2 格）。
 * @param {string} text 文本
 * @param {number} width 目标宽度
 * @returns {string} 补齐后的文本
 */
export function padDisplay(text, width) {
  const widthOf = (input) => [...String(input)].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
  const current = widthOf(text)
  return current >= width ? String(text) : String(text) + ' '.repeat(width - current)
}

/**
 * 渲染报告。
 * @param {object} report 报告
 * @param {{detail?:'full'|'brief'}} [options] 选项
 * @returns {string} 文本
 */
export function renderText(report, options = {}) {
  const detail = options.detail ?? 'full'
  if (report.action === 'explain') return renderExplain(report, detail)
  const lines = [`${labelOf(report)} · ${report.dockerfile}`]
  lines.push(`  ${report.message}`)
  switch (report.action) {
    case 'lint': renderLint(lines, report, detail); break
    case 'budget': renderBudget(lines, report, detail); break
    case 'base': renderBase(lines, report, detail); break
    case 'context': renderContext(lines, report, detail); break
    default: break
  }
  if (detail === 'full' && report.limitations) {
    lines.push('', '已知局限')
    for (const limitation of report.limitations) lines.push(`  · ${limitation}`)
  }
  return lines.join('\n')
}

/**
 * 按动作 + 结论给抬头（unknown_base 在 base 与 budget 两个动作下措辞不同）。
 * @param {object} report 报告
 * @returns {string} 抬头
 */
function labelOf(report) {
  if (report.action === 'base') {
    if (report.verdict === 'known') return '基础镜像：本地表里有'
    if (report.verdict === 'unknown_base') return '基础镜像：不在本地表'
    return '基础镜像：无法判断'
  }
  return VERDICT_LABEL[report.verdict] ?? 'Dockerfile 体检'
}

/**
 * lint 段。
 * @param {string[]} lines 行缓冲
 * @param {object} report 报告
 * @param {'full'|'brief'} detail 详细度
 * @returns {void}
 */
function renderLint(lines, report, detail) {
  if (report.findings) {
    for (const finding of report.findings) {
      lines.push(`  ${SEVERITY_MARK[finding.severity] ?? '·'} ${padDisplay(`[${finding.rule}]`, 32)}第 ${finding.line} 行  ${finding.title}`)
      lines.push(`      └ 原文：${finding.evidence}${finding.evidenceRedacted ? '（已打码）' : ''}`)
      if (finding.fingerprint) lines.push(`      └ 指纹：${finding.fingerprint}（不暴露原值）`)
      if (finding.note) lines.push(`      └ 说明：${finding.note}`)
      if (detail === 'full') lines.push(`      └ 修法：${finding.fix}`)
    }
  }
  if (report.suppressed?.length > 0) {
    lines.push('', `已抑制（${report.suppressed.length}）—— 抑制已留痕`)
    for (const item of report.suppressed) lines.push(`  · ${padDisplay(item.rule, 28)}第 ${item.line} 行  来源 ${item.suppressedBy}`)
  }
  if (report.warnings?.length > 0) {
    lines.push('', '警告')
    for (const warning of report.warnings) lines.push(`  · ${warning}`)
  }
}

/**
 * budget 段。
 * @param {string[]} lines 行缓冲
 * @param {object} report 报告
 * @param {'full'|'brief'} detail 详细度
 * @returns {void}
 */
function renderBudget(lines, report, detail) {
  const size = report
  if (size.layers) {
    lines.push('', `层数：共 ${size.layers.totalLayers} 层（最终阶段 ${size.layers.finalStageLayers} 层）`)
    if (detail === 'full') {
      for (const stage of size.layers.stages) {
        lines.push(`  · stage ${stage.stage}${stage.alias ? ` (${stage.alias})` : ''} ${stage.base}:${stage.tag ?? 'latest'} — ${stage.layers} 层，其它指令 ${stage.otherInstructions} 条`)
      }
    }
  }
  if (size.base) {
    lines.push('', `基础镜像：${size.base.image} · ${size.base.status === 'known' ? formatBytes(size.base.unpackedBytes) : 'unknown（不在本地表）'}`)
  }
  if (size.packages) {
    const knownCount = size.packages.known.length
    lines.push(`包估算：${knownCount} 个已知（${formatBytes(size.packages.bytes)}）· ${size.packages.unknown.length} 个未知`)
    if (detail === 'full') {
      for (const item of size.packages.known.slice(0, 10)) lines.push(`  · ${item.manager}:${item.name} ≈ ${formatBytes(item.bytes)}`)
      if (size.packages.known.length > 10) lines.push(`  · … 还有 ${size.packages.known.length - 10} 个`)
    }
  }
  if (size.copies) {
    lines.push(`COPY/ADD 实际字节：${formatBytes(size.copies.bytes)}（${size.copies.known.length} 条可测）· 未知 ${size.copies.unknown.length} 条`)
  }
  lines.push('', size.totalBytes === null
    ? `估算：null（${size.unknownContributions?.length ?? 0} 处未知贡献；已知部分 ${formatBytes(size.partialBytes)}）`
    : `估算：${formatBytes(size.totalBytes)}（±${size.tolerancePct}%，区间 ${formatBytes(size.range.min)} – ${formatBytes(size.range.max)}）· 预算 ${formatBytes(size.budgetBytes)} → ${size.overBudget ? '超了' : '在预算内'}`)
  if (detail === 'full' && size.unknownContributions?.length > 0) {
    lines.push('', '未知贡献（不猜，总体积记 null）')
    for (const item of size.unknownContributions) {
      lines.push(`  · ${item.kind}：${item.name ?? item.image ?? item.source ?? ''} ${item.reason ?? ''}`)
    }
  }
}

/**
 * base 段。
 * @param {string[]} lines 行缓冲
 * @param {object} report 报告
 * @param {'full'|'brief'} detail 详细度
 * @returns {void}
 */
function renderBase(lines, report, detail) {
  lines.push('', `本地快照表日期：${report.tableSourceDate}（不是实时 registry 数据）`)
  for (const stage of report.stages) {
    const stale = stage.stale === true ? ' · ⚠ 已过 EOL' : stage.stale === false ? ' · EOL 未到' : ''
    lines.push(`  · stage ${stage.stage}${stage.alias ? ` (${stage.alias})` : ''} ${stage.base}  ${stage.status === 'known' ? formatBytes(stage.unpackedBytes) : 'unknown'}${stage.pinned ? ' · 已固定' : ' · 未固定 tag'}${stale}`)
    if (detail === 'full' && stage.reason) lines.push(`      └ ${stage.reason}`)
  }
}

/**
 * context 段。
 * @param {string[]} lines 行缓冲
 * @param {object} report 报告
 * @param {'full'|'brief'} detail 详细度
 * @returns {void}
 */
function renderContext(lines, report, detail) {
  lines.push('', `.dockerignore：${report.dockerignore.present ? `${report.dockerignore.patterns} 条规则` : '不存在'}`)
  if (report.bigDirectories.length === 0) {
    lines.push('  上下文里没有常见大目录。')
    return
  }
  for (const dir of report.bigDirectories) {
    lines.push(`  · ${padDisplay(dir.name, 16)}${dir.ignored ? '已忽略' : '未忽略'}  ${dir.sizeBytes === null ? '（超过统计上限）' : formatBytes(dir.sizeBytes)}`)
  }
  if (detail === 'full' && report.leakedBytes > 0) lines.push(`  未忽略合计：${formatBytes(report.leakedBytes)}（每次构建都会上传）`)
}

/**
 * explain 段。
 * @param {object} report 报告
 * @param {'full'|'brief'} detail 详细度
 * @returns {string} 文本
 */
function renderExplain(report, detail) {
  const lines = []
  if (!report.rule) {
    lines.push(`规则集 ${report.ruleSetVersion} · 共 ${report.count} 条（严重度 ${report.severities.join(' > ')}）`)
    for (const severity of report.severities) {
      for (const rule of report.rules.filter((item) => item.severity === severity)) {
        lines.push(`  ${SEVERITY_MARK[severity]} ${padDisplay(severity, 9)}${padDisplay(rule.id, 28)}${rule.title}`)
      }
    }
    lines.push('', `  ${report.note}`)
    return lines.join('\n')
  }
  const rule = report.rule
  lines.push(`[${rule.id}] ${rule.title}`)
  lines.push(`  严重度 ${rule.severity} · 类别 ${rule.category}`)
  lines.push('', `  为什么算问题：${rule.why}`)
  lines.push(`  怎么修：${rule.fix}`)
  if (detail === 'full') {
    lines.push('', '  反例（会命中）：')
    for (const line of rule.examples.bad.split('\n')) lines.push(`    ${line}`)
    lines.push('  正例（不命中）：')
    for (const line of rule.examples.good.split('\n')) lines.push(`    ${line}`)
  }
  return lines.join('\n')
}

/**
 * 渲染 JSON。
 * @param {unknown} report 报告
 * @returns {string} JSON
 */
export function renderJson(report) {
  return JSON.stringify(report, null, 2)
}

/**
 * 字节格式化（供各报告复用）。
 * @param {number|null} bytes 字节
 * @returns {string} 文本
 */
function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export { padDisplay as pad }
