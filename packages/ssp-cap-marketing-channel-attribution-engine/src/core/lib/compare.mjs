/**
 * 对比：两个渠道，或两段时间。
 *
 * 只做「描述性差分」——abs / pct 两种，**不做显著性检验**；任何一侧归因转化 < 30 条，
 * 直接判 `verdict: 'insufficient-data'` 并写「样本不足，不能据此判断渠道优劣」，
 * 而不是给一个看起来很专业但站不住的「渠道 A 更好」。
 */

import { DAY_MS, parseTimestamp, isoOrNull } from './time.mjs'
import { buildReport, aggregateChannels, LOW_SAMPLE_THRESHOLD, MODELS, normalizeWindowDays, round } from './attribute.mjs'
import { AffiliateInputError } from './errors.mjs'

/** 参与差分的指标。 */
const DELTA_METRICS = ['conversions', 'revenue', 'cvr', 'revenuePerClick']

/**
 * 算两个数的差分（绝对差 + 百分比变化）。
 * @param {number|null} base 基准值
 * @param {number|null} next 对比值
 * @returns {{abs:number|null, pct:number|null}} 差分；算不出来给 null
 */
export function diffMetric(base, next) {
  if (typeof base !== 'number' || typeof next !== 'number' || !Number.isFinite(base) || !Number.isFinite(next)) {
    return { abs: null, pct: null }
  }
  const abs = round(next - base, 4)
  // 除零 → null（不是 Infinity，也不是 0）
  const pct = base === 0 ? null : round((next - base) / base, 4)
  return { abs, pct }
}

/**
 * 从一个渠道报表行里取指标（缺渠道给全 null）。
 * @param {Array<object>} rows 渠道行
 * @param {string} channel 渠道名
 * @returns {object|null} 渠道行
 */
function findRow(rows, channel) {
  return rows.find((row) => row.channel === channel) ?? null
}

/**
 * 生成对比结果。
 *
 * @param {object} input 输入
 * @param {Array<object>} input.clicks 规范化点击
 * @param {Array<object>} input.conversions 规范化转化
 * @param {'channel'|'period'} [input.by] 对比维度
 * @param {Array<object>} [input.sides] 两侧定义：{label, channel} 或 {label, from, to}
 * @param {number} [input.windowDays] 归因窗口（天）
 * @param {'last-touch'|'first-touch'} [input.model] 归属模型
 * @param {number} [input.lowSampleThreshold] 低样本门槛
 * @returns {object} 对比结果
 */
export function buildCompare(input) {
  const by = input.by === 'period' ? 'period' : 'channel'
  const model = MODELS.includes(input.model) ? input.model : 'last-touch'
  const windowDays = normalizeWindowDays(input.windowDays)
  const windowMs = windowDays * DAY_MS
  const threshold = Number.isFinite(input.lowSampleThreshold) && input.lowSampleThreshold > 0
    ? Math.round(input.lowSampleThreshold)
    : LOW_SAMPLE_THRESHOLD
  const warnings = []

  const full = buildReport({ clicks: input.clicks, conversions: input.conversions, windowDays, model, lowSampleThreshold: threshold })
  const primaryRows = full.channels[model]

  let sides = Array.isArray(input.sides) ? input.sides.filter((side) => side && typeof side === 'object') : []
  if (sides.length === 0) {
    if (by === 'channel') {
      // 没指定就自动取点击最多的两个渠道（明确告知用户取了哪两个）
      const ordered = [...primaryRows].sort((a, b) => b.clicks - a.clicks || a.channel.localeCompare(b.channel))
      sides = ordered.slice(0, 2).map((row) => ({ label: row.channel, channel: row.channel }))
      if (sides.length > 0) {
        warnings.push({ code: 'sides_auto', message: `没有指定 sides，已自动取点击最多的渠道：${sides.map((side) => side.label).join(' vs ')}。`, severity: 'info' })
      }
    } else {
      throw new AffiliateInputError('missing_sides', 'period 对比需要 sides：给出两个时间段 {label, from, to}', {
        hint: '例：{ "by": "period", "sides": [{ "label": "上周", "from": "2026-01-01", "to": "2026-01-07" }, { "label": "本周", "from": "2026-01-08", "to": "2026-01-14" }] }',
      })
    }
  }
  if (sides.length < 2) {
    throw new AffiliateInputError('missing_sides', `对比至少需要 2 侧，实际只有 ${sides.length} 侧`, {
      hint: by === 'channel' ? '给两个渠道：sides: [{label:"微信",channel:"微信"},{label:"小红书",channel:"小红书"}]' : '给两个时间段。',
    })
  }

  const results = sides.map((side) => {
    if (by === 'channel') {
      const channel = String(side.channel ?? side.label ?? '').trim()
      const row = channel ? findRow(primaryRows, channel) : null
      if (!row) {
        warnings.push({ code: 'channel_not_found', message: `渠道「${channel}」在这批数据里没有任何点击/转化，指标全为 null。`, severity: 'warn' })
        return {
          label: side.label ?? channel,
          channel,
          filter: { channel },
          clicks: 0, conversions: 0, revenue: null, currency: null, cvr: null, revenuePerClick: null, revenuePerConversion: null,
          attributed: 0,
          lowConfidence: true,
          sampleSize: { attributed: 0, threshold },
        }
      }
      return {
        label: side.label ?? row.channel,
        channel: row.channel,
        filter: { channel: row.channel },
        clicks: row.clicks,
        conversions: row.conversions,
        revenue: row.revenue,
        currency: row.currency,
        cvr: row.cvr,
        revenuePerClick: row.revenuePerClick,
        revenuePerConversion: row.revenuePerConversion,
        attributed: row.conversions,
        lowConfidence: row.conversions < threshold,
        sampleSize: { attributed: row.conversions, threshold },
      }
    }

    // period：点击与转化都按 [from, to] 过滤（简化口径，README 已写明）
    const fromMs = parseTimestamp(side.from)
    const toMs = parseTimestamp(side.to)
    if (fromMs === null || toMs === null) {
      throw new AffiliateInputError('invalid_period', `时间段不合法：${JSON.stringify({ from: side.from, to: side.to })}`, {
        hint: 'from / to 要能被解析成时间（推荐 ISO 8601，例如 2026-01-01）。',
      })
    }
    if (toMs < fromMs) {
      throw new AffiliateInputError('invalid_period', `时间段反了：from ${isoOrNull(fromMs)} 晚于 to ${isoOrNull(toMs)}`, { hint: '把 from / to 换过来。' })
    }
    const clicks = input.clicks.filter((click) => click.tsMs >= fromMs && click.tsMs <= toMs)
    const conversions = input.conversions.filter((conversion) => conversion.tsMs >= fromMs && conversion.tsMs <= toMs)
    const agg = aggregateChannels(clicks, conversions, { windowMs, model })
    return {
      label: side.label ?? `${isoOrNull(fromMs)} ~ ${isoOrNull(toMs)}`,
      filter: { from: isoOrNull(fromMs), to: isoOrNull(toMs) },
      clicks: agg.totals.clicks,
      conversions: agg.totals.conversions,
      revenue: agg.totals.revenue,
      currency: agg.totals.revenue === null ? null : (agg.rows.find((row) => row.currency)?.currency ?? null),
      cvr: agg.totals.cvr,
      revenuePerClick: agg.totals.revenuePerClick,
      revenuePerConversion: agg.totals.revenuePerConversion,
      attributed: agg.attributed,
      lowConfidence: agg.attributed < threshold,
      sampleSize: { attributed: agg.attributed, threshold },
    }
  })

  const [base, next] = results
  const delta = {}
  for (const metric of DELTA_METRICS) delta[metric] = diffMetric(base[metric], next[metric])

  const anyLowConfidence = base.lowConfidence || next.lowConfidence
  const verdict = anyLowConfidence ? 'insufficient-data' : 'directional'
  const verdictText = anyLowConfidence
    ? `样本不足，不能据此判断渠道优劣（${base.label} 归因转化 ${base.attributed} 条、${next.label} ${next.attributed} 条，门槛 ${threshold} 条）。`
    : `按 ${model} 描述性对比：${next.label} 相对 ${base.label}，转化 ${signed(delta.conversions.abs)}、cvr ${signed(delta.cvr.abs)}（仅描述这批发数据，未做显著性检验）。`

  if (anyLowConfidence) {
    warnings.push({ code: 'low_sample', message: verdictText, severity: 'warn' })
  }

  return {
    ok: true,
    action: 'compare',
    by,
    model,
    window: { days: windowDays, ms: windowMs },
    methodology: {
      ...full.methodology,
      compareNote: by === 'period'
        ? 'period 对比把点击与转化都限制在各自时间段内；跨越时间段边界的长链路会被截断（简化口径）。'
        : 'channel 对比直接取同一份报表里各渠道的行，归属口径一致。',
      delta: 'abs = 后一侧 − 前一侧；pct = (后−前)/前，基准为 0 或缺失时 pct 为 null。',
    },
    sides: results,
    delta,
    verdict,
    verdictText,
    sampleSize: {
      threshold,
      sides: results.map((side) => ({ label: side.label, attributed: side.attributed })),
    },
    warnings,
    notes: [
      '差值只描述这两批数据，不代表因果，也不代表未来。样本不足时 verdict 直接是 insufficient-data。',
    ],
  }
}

/**
 * 带符号的数值文案（差分展示用）。
 * @param {number|null} value 数值
 * @returns {string} 例如 "+3" / "-0.0123" / "无法计算"
 */
export function signed(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '无法计算'
  return `${value >= 0 ? '+' : ''}${value}`
}
