/**
 * 渲染层：一份给人/给模型看的文本，一份纯 JSON。
 * 四个动作各自的表格，但都遵守「结论在前、细节在后、局限必带」。
 */

import { tierMoney } from './cost.mjs'
import { VERDICT_LABELS } from './gate.mjs'

/**
 * 按「显示宽度」补空格（中文算 2 格）。
 * @param {string} text 文本
 * @param {number} width 目标显示宽度
 * @returns {string} 补齐后的文本
 */
export function padDisplay(text, width) {
  const displayWidth = (input) => [...String(input)].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
  const current = displayWidth(text)
  return current >= width ? String(text) : `${text}${' '.repeat(width - current)}`
}

/**
 * 数字 → 千分位。
 * @param {number|null|undefined} value 数字
 * @returns {string} 文本
 */
export function thousands(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'unknown'
  return Math.round(value).toLocaleString('en-US')
}

/**
 * 渲染 dataset 报告。
 * @param {object} result 体检结果
 * @returns {string} 文本
 */
export function renderDataset(result) {
  const lines = []
  const mark = result.ok ? '✅ 无阻断' : `⛔ ${result.blocking.length} 项阻断`
  lines.push(`llm-finetune-gate ${result.version} · 数据集体检 · ${result.label} → ${mark}`)
  lines.push(`  ${result.count} 条样本 · 格式 ${result.format} · 快照 sha256 ${result.snapshot.short}…（前 12 位）`)
  if (result.parseErrors.length > 0) lines.push(`  ⚠️ ${result.parseErrors.length} 行解析失败（已跳过）：第 ${result.parseErrors.map((item) => item.line).join('、')} 行`)
  lines.push('')
  lines.push(`  ${padDisplay('检查项', 14)}${padDisplay('结果', 46)}结论`)
  for (const check of result.checks) {
    const verdict = check.blocking ? '⛔ 阻断' : check.pass ? '✅ 通过' : '⚠️ 预警'
    lines.push(`  ${padDisplay(check.label, 14)}${padDisplay(check.message, 46)}${verdict}`)
    if (check.advice) lines.push(`      修法：${check.advice}`)
  }
  if ((result.checks.find((check) => check.id === 'duplicates')?.detail?.nearExamples ?? []).length > 0) {
    lines.push('')
    lines.push('  近似重复示例（shingle + Jaccard）：')
    for (const pair of result.checks.find((check) => check.id === 'duplicates').detail.nearExamples.slice(0, 5)) {
      lines.push(`    #${pair.a} ↔ #${pair.b}  相似度 ${pair.similarity}`)
    }
  }
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 cost 报告（三档对比）。
 * @param {object} result 成本结果
 * @returns {string} 文本
 */
export function renderCost(result) {
  const lines = []
  const base = result.base
  lines.push(`llm-finetune-gate ${result.version} · 成本估算 · ${base.samples} 样本 × ${base.avgTokens} token × ${base.epochs} 轮${result.status === 'unknown' ? '（单价 unknown）' : ''}`)
  lines.push(`  公式 ${result.formula ?? 'trainTokens = samples × avgTokens × epochs'}`)
  lines.push('')
  lines.push(`  ${padDisplay('档位', 12)}${padDisplay('轮数', 6)}${padDisplay('训练 token', 14)}${padDisplay('评测 token', 12)}${padDisplay('合计 token', 14)}金额`)
  for (const tier of result.tiers) {
    lines.push(
      `  ${padDisplay(tier.label, 12)}${padDisplay(String(tier.epochs), 6)}${padDisplay(thousands(tier.tokens.train), 14)}${padDisplay(thousands(tier.tokens.eval), 12)}${padDisplay(thousands(tier.tokens.total), 14)}${tierMoney(tier)}`,
    )
  }
  lines.push('')
  for (const tier of result.tiers) {
    lines.push(`  ${tier.label}（${tier.id}）的假设：`)
    for (const assumption of tier.assumptions) lines.push(`    - ${assumption}`)
    if (tier.cost.formula) lines.push(`    算式：${tier.cost.formula}`)
    if (tier.note) lines.push(`    备注：${tier.note}`)
  }
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 gate 报告。
 * @param {object} result 闸门结果
 * @returns {string} 文本
 */
export function renderGate(result) {
  const lines = []
  const mark = result.pass ? '✅ 通过' : '❌ 不通过'
  lines.push(`llm-finetune-gate ${result.version} · 验收闸门 · ${result.metric} → ${result.verdictLabel}（${mark}）`)
  lines.push(`  训练前 ${result.before.pct}%（${result.before.scale === 'ratio' ? `${result.before.raw} 比例` : '百分点'}） → 训练后 ${result.after.pct}%：差值 ${result.deltaPct} 个百分点`)
  lines.push(`  阈值：至少改进 +${result.threshold.minImprovementPct} 个百分点；退步容忍 ${result.threshold.maxRegressionPct}`)
  lines.push(`  噪声：${result.noise.n === null ? '未给评测样本数' : `n=${result.noise.n}，95% 噪声带 ±${result.noise.bandPct} 个百分点`}${result.noise.withinNoise ? '（差值在噪声带内）' : ''}`)
  lines.push('')
  lines.push(`  判定：${result.reason}`)
  if (result.notes.length > 0) {
    lines.push('')
    for (const note of result.notes) lines.push(`  · ${note}`)
  }
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 渲染 plan 报告。
 * @param {object} result 计划
 * @returns {string} 文本
 */
export function renderPlan(result) {
  const lines = []
  const mark = result.ready ? '✅ 可以交给外部平台开训' : '⛔ 还不能开训'
  lines.push(`llm-finetune-gate ${result.version} · 微调计划 · runId ${result.runId} → ${mark}`)
  lines.push(`  超参 epochs=${result.hyperparams.epochs} · batch=${result.hyperparams.batchSize} · lr=${result.hyperparams.learningRate} · lora=${result.hyperparams.loraRank} · seed=${result.hyperparams.seed} · 基座 ${result.hyperparams.baseModel || '(未填)'}`)
  lines.push(`  验收 ${result.acceptance.metric} 至少 +${result.acceptance.minImprovementPct} 个百分点（退步容忍 ${result.acceptance.maxRegressionPct}）· 评测集 ${result.acceptance.evalSet || '(未填)'}`)
  lines.push('')
  if (result.dataset) {
    lines.push(`  数据集 ${result.dataset.count} 条 · 快照 ${result.dataset.snapshot.short}… · 阻断 ${result.dataset.blocking.length} 项${result.dataset.ok ? '' : `（${result.dataset.blocking.join(' / ')}）`}`)
  } else {
    lines.push('  数据集：未提供（跳过六项体检）')
  }
  if (result.cost) {
    const recommended = result.cost.tiers.find((tier) => tier.id === 'recommended')
    const lean = result.cost.tiers.find((tier) => tier.id === 'lean')
    const conservative = result.cost.tiers.find((tier) => tier.id === 'conservative')
    lines.push(`  成本：最省 ${tierMoney(lean)} · 推荐 ${tierMoney(recommended)} · 保守 ${tierMoney(conservative)}（${result.cost.status === 'unknown' ? '单价 unknown' : '按本地单价'}）`)
  } else {
    lines.push('  成本：未估算（缺 samples）')
  }
  if (result.gate) lines.push(`  gate：${result.gate.verdictLabel}（${result.gate.pass ? '通过' : '不通过'}），差值 ${result.gate.deltaPct} 个百分点`)
  lines.push('')
  lines.push('  可复现清单：')
  for (const item of result.checklist) {
    const status = item.done ? '✓' : item.required ? '✗' : '·'
    lines.push(`    ${status} ${item.label}：${item.value === null || item.value === undefined ? '(缺)' : item.value}`)
  }
  if (result.blocking.length > 0) {
    lines.push('')
    lines.push(`  阻断：${result.blocking.join(' / ')}`)
  }
  if (result.warnings.length > 0) {
    lines.push(`  预警：${result.warnings.join(' / ')}`)
  }
  lines.push('')
  for (const note of result.notes) lines.push(`  · ${note}`)
  lines.push('')
  lines.push('  已知局限：')
  for (const item of result.limitations) lines.push(`    · ${item}`)
  return lines.join('\n')
}

/**
 * 按 action 分发渲染。
 * @param {object} result runFinetuning 的返回值
 * @returns {string} 文本
 */
export function renderText(result) {
  if (result.action === 'dataset') return renderDataset(result)
  if (result.action === 'cost') return renderCost(result)
  if (result.action === 'gate') return renderGate(result)
  if (result.action === 'plan') return renderPlan(result)
  return JSON.stringify(result, null, 2)
}

/**
 * 渲染纯 JSON。
 * @param {object} value 任意可序列化值
 * @returns {string} 缩进 JSON
 */
export function renderJson(value) {
  return JSON.stringify(value, null, 2)
}

export { VERDICT_LABELS }
