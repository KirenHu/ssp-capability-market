/**
 * PR Evidence Card 生成器与 CI 质量门禁评估器。
 *
 * 将 Diff 变异测试得分（Mutation Score）与 AI-Slop 静态审计健康分（Slop Health Score）
 * 融合为可机读的 JSON 门禁报告与可直接粘贴到 GitHub PR 评论区的 Markdown 证据卡。
 */

export const DEFAULT_GATE_THRESHOLDS = Object.freeze({
  minMutationScore: 80,
  maxHighSlop: 0,
  maxTotalSlop: null,
  requireBaselinePass: true,
})

/**
 * 按配置阈值评估合并门禁是否放行（PASS / FAIL）。
 */
export function evaluateGate({ mutation, slop, thresholds = {} }) {
  const resolved = {
    minMutationScore: Number.isFinite(thresholds.minMutationScore)
      ? thresholds.minMutationScore
      : DEFAULT_GATE_THRESHOLDS.minMutationScore,
    maxHighSlop: Number.isFinite(thresholds.maxHighSlop)
      ? thresholds.maxHighSlop
      : DEFAULT_GATE_THRESHOLDS.maxHighSlop,
    maxTotalSlop: Number.isFinite(thresholds.maxTotalSlop)
      ? thresholds.maxTotalSlop
      : DEFAULT_GATE_THRESHOLDS.maxTotalSlop,
    requireBaselinePass: thresholds.requireBaselinePass !== false,
  }

  const reasons = []

  if (resolved.requireBaselinePass && mutation && mutation.baseline && !mutation.baseline.ok) {
    reasons.push(`Baseline tests failed: ${mutation.baseline.summary || 'non-zero exit code'}`)
  }

  const mutationScore = mutation ? mutation.score : 100
  if (mutation && mutation.total > 0 && mutationScore < resolved.minMutationScore) {
    reasons.push(
      `Diff mutation score ${mutationScore}% is below threshold ${resolved.minMutationScore}% (${mutation.survived} survived mutant${mutation.survived === 1 ? '' : 's'})`,
    )
  }

  const highSlop = slop && slop.bySeverity ? slop.bySeverity.high || 0 : 0
  const mediumSlop = slop && slop.bySeverity ? slop.bySeverity.medium || 0 : 0
  const lowSlop = slop && slop.bySeverity ? slop.bySeverity.low || 0 : 0
  const totalSlop = slop ? slop.totalFindings || 0 : 0
  const slopHealthScore = slop ? slop.healthScore : 100

  if (highSlop > resolved.maxHighSlop) {
    reasons.push(
      `Found ${highSlop} high-severity AI-slop issue${highSlop === 1 ? '' : 's'} (max allowed: ${resolved.maxHighSlop})`,
    )
  }

  if (resolved.maxTotalSlop !== null && totalSlop > resolved.maxTotalSlop) {
    reasons.push(
      `Found ${totalSlop} total AI-slop issue${totalSlop === 1 ? '' : 's'} (max allowed: ${resolved.maxTotalSlop})`,
    )
  }

  const passed = reasons.length === 0

  return {
    passed,
    verdict: passed ? 'PASS' : 'FAIL',
    reasons,
    thresholds: resolved,
    summary: {
      mutationScore,
      slopHealthScore,
      totalMutants: mutation ? mutation.total : 0,
      killed: mutation ? mutation.killed : 0,
      survived: mutation ? mutation.survived : 0,
      timeout: mutation ? mutation.timeout : 0,
      highSlop,
      mediumSlop,
      lowSlop,
      totalSlop,
    },
  }
}

function escapeMdCell(value) {
  return String(value || '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

/**
 * 生成可直接贴入 GitHub PR 评论 / CI Summary 的 Markdown PR Evidence Card。
 */
export function renderMarkdownEvidenceCard(report) {
  const gate = report.gate || evaluateGate({ mutation: report.mutation, slop: report.slop })
  const mutation = report.mutation || { total: 0, killed: 0, survived: 0, timeout: 0, score: 100, results: [] }
  const slop = report.slop || { scannedFiles: 0, healthScore: 100, totalFindings: 0, bySeverity: { high: 0, medium: 0, low: 0 }, findings: [] }
  const verdictEmoji = gate.passed ? '✅ PASS' : '❌ FAIL'
  const lines = []

  lines.push(`## 🦷 DiffBite PR Evidence Card — ${verdictEmoji}`)
  lines.push('')
  lines.push('| Gate Metric | Score / Count | Threshold | Status |')
  lines.push('| :--- | :---: | :---: | :---: |')

  const baselinePass = !mutation.baseline || mutation.baseline.ok
  lines.push(
    `| **Baseline Test Suite** | ${baselinePass ? 'Green' : 'Red'} (${mutation.baseline ? mutation.baseline.durationMs : 0}ms) | Green | ${baselinePass ? '✅' : '❌'} |`,
  )
  const mutPass = mutation.total === 0 || mutation.score >= gate.thresholds.minMutationScore
  lines.push(
    `| **Diff Mutation Score** | **${mutation.score}%** (${mutation.killed} killed / ${mutation.survived} survived / ${mutation.timeout} timeout) | ≥ ${gate.thresholds.minMutationScore}% | ${mutPass ? '✅' : '❌'} |`,
  )
  const slopPass = (slop.bySeverity.high || 0) <= gate.thresholds.maxHighSlop
  lines.push(
    `| **AI-Slop Audit Health** | **${slop.healthScore}/100** (${slop.bySeverity.high || 0} high, ${slop.bySeverity.medium || 0} medium) | ≤ ${gate.thresholds.maxHighSlop} high | ${slopPass ? '✅' : '❌'} |`,
  )
  lines.push('')

  if (!gate.passed && gate.reasons.length > 0) {
    lines.push('### 🚫 Gate Blocking Reasons')
    for (const reason of gate.reasons) {
      lines.push(`- ${reason}`)
    }
    lines.push('')
  }

  const survived = (mutation.results || []).filter((r) => r.status === 'SURVIVED')
  if (survived.length > 0) {
    lines.push(`### 🐛 Survived Mutants (${survived.length} Bug${survived.length === 1 ? '' : 's'} Missed by Tests)`)
    lines.push('')
    lines.push('| ID | Location | Operator | Original → Mutated | Recommended Fix |')
    lines.push('| :--- | :--- | :--- | :--- | :--- |')
    for (const item of survived) {
      const loc = `\`${item.file}:${item.line}\``
      const diffCode = `\`${escapeMdCell(item.originalLine)}\` → \`${escapeMdCell(item.mutatedLine)}\``
      lines.push(`| \`${item.id}\` | ${loc} | ${escapeMdCell(item.operatorLabel)} | ${diffCode} | ${escapeMdCell(item.fixHint)} |`)
    }
    lines.push('')
  } else if (mutation.total > 0) {
    lines.push(`### 🛡️ Mutation Coverage`)
    lines.push(`All **${mutation.total}** diff-scoped mutants were caught by the test suite in isolated sandboxes (${mutation.totalDurationMs}ms).`)
    lines.push('')
  }

  if (slop.findings && slop.findings.length > 0) {
    lines.push(`### 🧹 AI-Slop & Fake-Test Findings (${slop.findings.length})`)
    lines.push('')
    lines.push('| Severity | Rule | Location | Detail |')
    lines.push('| :---: | :--- | :--- | :--- |')
    for (const f of slop.findings) {
      const badge = f.severity === 'high' ? '🔴 HIGH' : f.severity === 'medium' ? '🟡 MED' : '🔵 LOW'
      lines.push(`| ${badge} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${escapeMdCell(f.message)} |`)
    }
    lines.push('')
  } else {
    lines.push('### ✨ AI-Slop Audit')
    lines.push(`Scanned **${slop.scannedFiles}** changed file(s) — zero AI-slop or fake-test patterns detected.`)
    lines.push('')
  }

  const duration = report.durationMs ?? ((mutation.totalDurationMs || 0))
  lines.push(`<sub>Generated by <strong>DiffBite</strong> in ${duration}ms · Test command: <code>${escapeMdCell(mutation.testCommand || 'n/a')}</code> · Zero runtime dependencies</sub>`)

  return lines.join('\n')
}
