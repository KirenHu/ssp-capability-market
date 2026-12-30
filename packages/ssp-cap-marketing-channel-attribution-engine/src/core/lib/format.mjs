/**
 * 渲染层：把结果压成模型/人读得懂的文本；`--json` 走纯 JSON。
 *
 * 版式原则：**先给结论（含 lowConfidence 横幅），再给数据表，最后给口径与局限**。
 * 「样本不足」必须在第一屏就看得见，不能埋在第 40 行。
 */

/**
 * 按显示宽度补空格（中文算 2 格）。
 * @param {string} text 文本
 * @param {number} width 宽度
 * @returns {string} 补齐文本
 */
export function padDisplay(text, width) {
  const displayWidth = (input) => [...String(input)].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
  const current = displayWidth(text)
  return current >= width ? String(text) : String(text) + ' '.repeat(width - current)
}

/**
 * 数值展示：null → '—'（明确表示「算不出来」，不是 0）。
 * @param {number|null|undefined} value 数值
 * @param {number} [digits] 小数位
 * @returns {string} 文本
 */
export function num(value, digits = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return String(Math.round(value * 10 ** digits) / 10 ** digits)
}

/**
 * 渲染任意动作结果。
 * @param {object} result runAction 的返回
 * @param {{detail?:'full'|'brief'}} [options] 选项
 * @returns {string} 文本
 */
export function renderResult(result, options = {}) {
  const detail = options.detail ?? 'full'
  switch (result.action) {
    case 'link': return renderLink(result, detail)
    case 'parse': return renderParse(result, detail)
    case 'report': return renderReport(result, detail)
    case 'compare': return renderCompare(result, detail)
    default: return `${result.tool} ${result.version} · ${result.action}\n${JSON.stringify(result, null, 2)}`
  }
}

/**
 * 渲染 link 结果。
 * @param {object} result 结果
 * @param {string} detail 详细程度
 * @returns {string} 文本
 */
function renderLink(result, detail) {
  const lines = [`channel-attribution ${result.version} · link · 本地生成（不联网）`, '']
  lines.push(`  链接：${result.url}`)
  const added = Object.entries(result.added ?? {})
  lines.push(`  新增参数：${added.length > 0 ? added.map(([key, value]) => `${key}=${value}`).join(' · ') : '（无）'}`)
  if (result.ref) lines.push(`  ref 短码：${result.ref.code}${result.ref.hashed ? `（由明文标识哈希而来，${result.ref.algorithm}）` : '（原样使用）'}`)
  if ((result.preserved && Object.keys(result.preserved).length > 0)) {
    lines.push(`  保留的原有参数：${Object.keys(result.preserved).join(' · ')}`)
  }
  if ((result.conflicts ?? []).length > 0) {
    lines.push('  ⚠️ 冲突（保留原值，没覆盖）：')
    for (const conflict of result.conflicts) {
      lines.push(`    - ${conflict.key}：原值 ${conflict.existing} ≠ 请求 ${conflict.requested}`)
    }
  }
  if ((result.overwritten ?? []).length > 0) {
    lines.push('  ⚠️ 已覆盖（keepExisting:false）：')
    for (const item of result.overwritten) lines.push(`    - ${item.key}：${item.from} → ${item.to}`)
  }
  appendWarnings(lines, result.warnings, detail)
  if (detail === 'full') appendNotes(lines, result.notes)
  return lines.join('\n')
}

/**
 * 渲染 parse 结果。
 * @param {object} result 结果
 * @param {string} detail 详细程度
 * @returns {string} 文本
 */
function renderParse(result, detail) {
  const attribution = result.attribution ?? {}
  const lines = [`channel-attribution ${result.version} · parse · ${result.origin}${result.path}`, '']
  lines.push(`  渠道（channel）：${attribution.channel ?? '—'}`)
  lines.push(`  utm_source=${attribution.source ?? '—'} · utm_medium=${attribution.medium ?? '—'} · utm_campaign=${attribution.campaign ?? '—'}`)
  lines.push(`  utm_content=${attribution.content ?? '—'} · utm_term=${attribution.term ?? '—'} · ref=${attribution.ref ?? '—'}`)
  lines.push(`  缺少的 utm：${(result.missingUtm ?? []).join(' · ') || '（无）'}`)
  if (detail === 'full') {
    const keys = Object.keys(result.params ?? {})
    if (keys.length > 0) lines.push(`  全部参数：${keys.map((key) => `${key}=${JSON.stringify(result.params[key])}`).join(' · ')}`)
  }
  appendWarnings(lines, result.warnings, detail)
  if (detail === 'full') appendNotes(lines, result.notes)
  return lines.join('\n')
}

/**
 * 渲染 report 结果。
 * @param {object} result 结果
 * @param {string} detail 详细程度
 * @returns {string} 文本
 */
function renderReport(result, detail) {
  const lines = [`channel-attribution ${result.version} · report · 本地归因（不联网、不埋点）`, '']
  const sample = result.sampleSize ?? {}
  lines.push(`  样本：输入 ${result.counts?.input ?? 0} 条 → 点击 ${sample.clicks ?? 0} · 转化 ${sample.conversions ?? 0} · 已归因 ${sample.attributed ?? 0} · 未归因 ${sample.unattributed ?? 0}`)
  if (result.lowConfidence) {
    lines.push(`  ⚠️ 低置信度：${result.lowConfidenceMessage}`)
  } else {
    lines.push(`  ✅ 样本量 ≥ 门槛 ${sample.threshold} 条（只是「够看」，仍非统计显著性检验）`)
  }
  lines.push('')

  const primary = result.methodology?.primaryModel ?? 'last-touch'
  for (const model of ['last-touch', 'first-touch']) {
    const rows = result.channels?.[model] ?? []
    const mark = model === primary ? '（主）' : ''
    lines.push(`  归属模型 ${model}${mark}`)
    if (rows.length === 0) {
      lines.push('    （没有渠道数据）')
      continue
    }
    lines.push(`    ${padDisplay('渠道', 16)} ${padDisplay('点击', 6)} ${padDisplay('转化', 6)} ${padDisplay('cvr', 8)} ${padDisplay('收入', 10)} ${padDisplay('每点击收入', 10)}`)
    for (const row of rows) {
      lines.push(`    ${padDisplay(row.channel, 16)} ${padDisplay(String(row.clicks), 6)} ${padDisplay(String(row.conversions), 6)} ${padDisplay(num(row.cvr, 4), 8)} ${padDisplay(num(row.revenue, 2), 10)} ${padDisplay(num(row.revenuePerClick, 2), 10)}`)
    }
    const totals = result.totals?.[model]
    if (totals) {
      lines.push(`    ${padDisplay('合计', 16)} ${padDisplay(String(totals.clicks), 6)} ${padDisplay(String(totals.conversions), 6)} ${padDisplay(num(totals.cvr, 4), 8)} ${padDisplay(num(totals.revenue, 2), 10)} ${padDisplay(num(totals.revenuePerClick, 2), 10)}`)
    }
    lines.push('')
  }

  const unattributed = result.unattributed ?? {}
  if (unattributed.count > 0) {
    const reasons = Object.entries(unattributed.reasons ?? {}).map(([key, value]) => `${key} ${value}`).join(' · ')
    lines.push(`  未归因转化 ${unattributed.count} 条：${reasons}`)
  }
  if (detail === 'full') {
    const method = result.methodology ?? {}
    lines.push('  口径：')
    lines.push(`    · 窗口 ${method.windowDays} 天（${method.windowBasis}）`)
    lines.push(`    · 匹配：${method.matching}；${method.dedupe}`)
    lines.push(`    · ${method.noSignificanceTest}`)
  }
  appendWarnings(lines, result.warnings, detail)
  if (detail === 'full') appendNotes(lines, result.notes)
  return lines.join('\n')
}

/**
 * 渲染 compare 结果。
 * @param {object} result 结果
 * @param {string} detail 详细程度
 * @returns {string} 文本
 */
function renderCompare(result, detail) {
  const lines = [`channel-attribution ${result.version} · compare · by ${result.by} · 模型 ${result.model}`, '']
  const sides = result.sides ?? []
  lines.push(`  ${padDisplay('侧', 14)} ${padDisplay('点击', 6)} ${padDisplay('转化', 6)} ${padDisplay('cvr', 8)} ${padDisplay('收入', 10)} ${padDisplay('归因转化', 10)}`)
  for (const side of sides) {
    lines.push(`  ${padDisplay(side.label, 14)} ${padDisplay(String(side.clicks), 6)} ${padDisplay(String(side.conversions), 6)} ${padDisplay(num(side.cvr, 4), 8)} ${padDisplay(num(side.revenue, 2), 10)} ${padDisplay(String(side.attributed), 10)}${side.lowConfidence ? '  ⚠️低样本' : ''}`)
  }
  lines.push('')
  const delta = result.delta ?? {}
  if (delta.conversions || delta.cvr) {
    lines.push(`  差分（后侧 − 前侧）：转化 ${num(delta.conversions?.abs, 2)}（${num(delta.conversions?.pct, 4)}）· cvr ${num(delta.cvr?.abs, 4)}（${num(delta.cvr?.pct, 4)}）· 收入 ${num(delta.revenue?.abs, 2)}（${num(delta.revenue?.pct, 4)}）`)
  }
  const mark = result.verdict === 'insufficient-data' ? '⚠️' : '✅'
  lines.push(`  ${mark} 结论：${result.verdictText}`)
  if (detail === 'full') {
    lines.push(`  口径：${result.methodology?.compareNote ?? ''}`)
    lines.push(`        ${result.methodology?.delta ?? ''}`)
  }
  appendWarnings(lines, result.warnings, detail)
  if (detail === 'full') appendNotes(lines, result.notes)
  return lines.join('\n')
}

/**
 * 追加 warnings 段。
 * @param {string[]} lines 行缓冲
 * @param {Array<object>} warnings 警告
 * @param {string} detail 详细程度
 * @returns {void}
 */
function appendWarnings(lines, warnings, detail) {
  const list = warnings ?? []
  if (list.length === 0) return
  lines.push('')
  lines.push('  警告：')
  const shown = detail === 'brief' ? list.slice(0, 3) : list
  for (const item of shown) lines.push(`    - [${item.code}] ${item.message}`)
  if (shown.length < list.length) lines.push(`    - 还有 ${list.length - shown.length} 条（--json 看全量）`)
}

/**
 * 追加 notes 段。
 * @param {string[]} lines 行缓冲
 * @param {string[]} notes 说明
 * @returns {void}
 */
function appendNotes(lines, notes) {
  const list = notes ?? []
  if (list.length === 0) return
  lines.push('')
  lines.push('  说明：')
  for (const note of list) lines.push(`    · ${note}`)
}

/**
 * 渲染 JSON。
 * @param {object} result 结果
 * @returns {string} 格式化 JSON
 */
export function renderJson(result) {
  return JSON.stringify(result, null, 2)
}
