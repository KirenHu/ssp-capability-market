/**
 * 验收闸门：**训练前 vs 训练后，改进 / 持平 / 退步，三态里只有一个能过**。
 *
 * 口径（README / 报告 / 测试一致）：
 * - 输入两组评测分数（用户提供）：`before` 与 `after`，可以是百分点（72.5）或比例（0.725），
 *   统一折成**百分点**比较：`delta = after − before`；
 * - `improved` 且**通过**：`delta ≥ minImprovementPct`（默认 +2 个百分点）；
 * - `flat`（持平）：`0 ≤ delta < minImprovementPct` —— **不通过**，报告里明说「没有达标的改进」；
 * - `regressed`（退步）：`delta < −maxRegressionPct`（默认 0 = 任何下跌都算退步）—— **不通过**。
 *
 * 两条防自欺：
 * 1. **不达标就 fail**：`pass` 只在 `improved` 时为 true，绝不因为「delta 是正的」就说有提升；
 * 2. **能算噪声带就算**：调用方给了评测集样本数 `n` 时，按二项分布算 95% 噪声带
 *    （`1.96 × √(p₁(1−p₁)/n₁ + p₂(1−p₂)/n₂)`），跌进噪声带就标 `withinNoise: true`
 *    并把结论压回 `flat`——避免把随机波动当「提升」。
 */

/** 判定阈值默认值。 */
export const DEFAULT_GATE_OPTIONS = Object.freeze({
  minImprovementPct: 2,
  maxRegressionPct: 0,
})

/** 三种判定。 */
export const GATE_VERDICTS = Object.freeze(['improved', 'flat', 'regressed'])

/** 中文标签（报告与测试共用）。 */
export const VERDICT_LABELS = Object.freeze({
  improved: '改进',
  flat: '持平',
  regressed: '退步',
})

/**
 * 保留 n 位小数。
 * @param {number} value 数值
 * @param {number} digits 位数
 * @returns {number} 结果
 */
function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 把分数折成百分点：0–1 的比例按 ×100 处理，>1 视为已经是百分点。
 * @param {unknown} value 原始分数
 * @param {string} name 名字（报错用）
 * @returns {{pct:number, raw:number, scale:'ratio'|'percent'}} 折好的分数
 */
export function toPercent(value, name) {
  const number = Number(value)
  if (!Number.isFinite(number)) {
    const error = new Error(`${name} 必须是数字（百分点或 0–1 的比例），收到 ${JSON.stringify(value)}`)
    error.code = 'invalid_score'
    throw error
  }
  if (number < 0) {
    const error = new Error(`${name} 不能是负数，收到 ${number}`)
    error.code = 'invalid_score'
    throw error
  }
  if (number <= 1) return { pct: round(number * 100, 4), raw: number, scale: 'ratio' }
  if (number > 100) {
    const error = new Error(`${name} 超过 100（${number}）：请确认是百分点还是 0–1 比例，别把 72 和 0.72 混用`)
    error.code = 'invalid_score'
    throw error
  }
  return { pct: round(number, 4), raw: number, scale: 'percent' }
}

/**
 * 二项分布的标准误（比例口径）。
 * @param {number} pct 百分比
 * @param {number} n 样本数
 * @returns {number|null} 标准误（百分点），无 n 时 null
 */
function standardError(pct, n) {
  if (!Number.isFinite(n) || n <= 0) return null
  const p = Math.min(1, Math.max(0, pct / 100))
  return Math.sqrt((p * (1 - p)) / n) * 100
}

/**
 * 判定训练前后的验收结论。
 * @param {object} args 参数（before / after / minImprovementPct / maxRegressionPct / n）
 * @param {object} [defaults] 配置默认值
 * @returns {object} 闸门报告
 */
export function evaluateGate(args = {}, defaults = {}) {
  const before = toPercent(args.before ?? args.beforePct, 'before')
  const after = toPercent(args.after ?? args.afterPct, 'after')
  const minImprovementPct = Number(args.minImprovementPct ?? defaults.minImprovementPct ?? DEFAULT_GATE_OPTIONS.minImprovementPct)
  const maxRegressionPct = Number(args.maxRegressionPct ?? defaults.maxRegressionPct ?? DEFAULT_GATE_OPTIONS.maxRegressionPct)
  if (!Number.isFinite(minImprovementPct) || minImprovementPct < 0) {
    const error = new Error(`minImprovementPct 必须是非负数（百分点），收到 ${JSON.stringify(args.minImprovementPct)}`)
    error.code = 'invalid_threshold'
    throw error
  }
  if (!Number.isFinite(maxRegressionPct) || maxRegressionPct < 0) {
    const error = new Error(`maxRegressionPct 必须是非负数（百分点），收到 ${JSON.stringify(args.maxRegressionPct)}`)
    error.code = 'invalid_threshold'
    throw error
  }

  const deltaPct = round(after.pct - before.pct, 4)
  const n = args.n ?? args.samples ?? defaults.n ?? null
  const noiseBandPct = (() => {
    const seBefore = standardError(before.pct, args.nBefore ?? n)
    const seAfter = standardError(after.pct, args.nAfter ?? n)
    if (seBefore === null || seAfter === null) return null
    return round(1.96 * Math.sqrt(seBefore ** 2 + seAfter ** 2), 4)
  })()

  let verdict
  if (deltaPct < -maxRegressionPct) verdict = 'regressed'
  else if (deltaPct >= minImprovementPct) verdict = 'improved'
  else verdict = 'flat'

  // 跌进噪声带：即使数字上过了阈值，也不能声称提升
  const withinNoise = noiseBandPct !== null && Math.abs(deltaPct) < noiseBandPct
  let noiseNote = null
  if (withinNoise) {
    noiseNote = `差值 ${deltaPct} 个百分点落在 95% 噪声带 ±${noiseBandPct} 内：这个差距用 ${n} 条评测样本分不出来，不能当作提升或退步`
    if (verdict === 'improved') verdict = 'flat'
    if (verdict === 'regressed' && Math.abs(deltaPct) < noiseBandPct) verdict = 'flat'
  }

  const pass = verdict === 'improved'
  const reason = (() => {
    if (verdict === 'improved') {
      return `改进 ${deltaPct} 个百分点 ≥ 阈值 ${minImprovementPct}：达标`
    }
    if (verdict === 'flat') {
      if (deltaPct < 0) return `跌了 ${Math.abs(deltaPct)} 个百分点，但在退步容忍度 ${maxRegressionPct} 内，且没达到 +${minImprovementPct} 的改进阈值：判持平（不通过）`
      return `只涨了 ${deltaPct} 个百分点，没达到阈值 +${minImprovementPct}：判持平（不通过）——这不是"有提升"`
    }
    return `退步 ${Math.abs(deltaPct)} 个百分点（超过容忍度 ${maxRegressionPct}）：判退步，不要上线`
  })()

  const notes = [reason]
  if (noiseNote) notes.push(noiseNote)
  if (verdict === 'flat' && deltaPct > 0) notes.push('数字是正的但没达标：把样本补到评测能分辨差异（或提高阈值意义）再谈')
  if (verdict === 'regressed') notes.push('退步可能来自过拟合或数据泄漏：先查训练集与评测集是否有重叠（用 dataset 动作的 sha256 + 重复率）')

  return {
    action: 'gate',
    ok: pass,
    pass,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict],
    metric: args.metric ? String(args.metric) : 'score',
    before: { pct: before.pct, raw: before.raw, scale: before.scale },
    after: { pct: after.pct, raw: after.raw, scale: after.scale },
    deltaPct,
    threshold: { minImprovementPct, maxRegressionPct },
    noise: {
      n: n === null ? null : Number(n),
      bandPct: noiseBandPct,
      withinNoise,
      note: noiseNote ?? (noiseBandPct === null ? '没给评测样本数 n：算不出噪声带，只按数字比（建议给 n）' : '差值在噪声带外，可以按数字比'),
    },
    reason,
    notes,
    checks: [
      { id: 'threshold', label: '最小可接受改进', value: minImprovementPct, unit: '百分点', pass: deltaPct >= minImprovementPct },
      { id: 'regression', label: '退步容忍度', value: maxRegressionPct, unit: '百分点', pass: deltaPct >= -maxRegressionPct },
      { id: 'noise', label: '噪声带（95%）', value: noiseBandPct, unit: '百分点', pass: !withinNoise },
    ],
  }
}
