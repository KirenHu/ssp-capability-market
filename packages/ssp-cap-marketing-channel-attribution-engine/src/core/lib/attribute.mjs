/**
 * 归因引擎：把「点击」与「转化」按规则对上，再按渠道汇总。
 *
 * 口径（README 里也写一遍，报告里每次再带一次）：
 * - 归属模型只做两种：**last-touch**（转化前最后一次点击）与 **first-touch**（窗口内第一次点击）；
 * - 归因窗口默认 30 天，可配；规则 = `点击时间 ≤ 转化时间 ≤ 点击时间 + 窗口`；
 * - 匹配键优先级：`click_id` → `visitor_id` → `ref`；都没有则「不可归因」；
 * - 除零一律返回 `null`（不是 0、不是 Infinity、不是 NaN）；
 * - 归因转化数 < 30 条 → `lowConfidence: true`，并明确写「样本不足，不能据此判断渠道优劣」。
 */

import { DAY_MS, daysBetween } from './time.mjs'
import { AffiliateInputError } from './errors.mjs'

/** 默认归因窗口（天）。 */
export const DEFAULT_WINDOW_DAYS = 30

/** 低于这个归因转化数就判「样本不足」。 */
export const LOW_SAMPLE_THRESHOLD = 30

/** 支持的归属模型。 */
export const MODELS = ['last-touch', 'first-touch']

/** 固定能力边界。 */
export const LIMITATIONS = [
  '完全不联网、不埋点、不接第三方统计：点击/转化必须由调用方用本地 JSON/JSONL 传入。',
  '只做 last-touch 与 first-touch 两种归属；线性、时间衰减、位置加权、多点归因都没做。',
  '不做统计显著性检验（没有置信区间、没有 p 值）；样本不足时只给 lowConfidence，不给「哪个渠道更好」的结论。',
  '同一 click_id 只保留第一条点击（重复的进 skipped）；不跨设备、不跨浏览器合并身份。',
  '收入按原币种相加；出现多币种时 revenue 返回 null 并给 revenueByCurrency，不做汇率换算。',
  '直接流量（没有 utm_source 也没有 ref 的点击）归到 "(direct)"，不猜它来自哪个渠道。',
]

/**
 * 取点击的渠道名。
 * @param {object} click 规范化点击
 * @returns {string} 渠道名
 */
export function channelOf(click) {
  return click.channel ?? click.source ?? click.ref ?? '(direct)'
}

/**
 * 把一条转化归因到一次点击。
 *
 * @param {object} conversion 规范化转化
 * @param {{byClickId:Map<string,object[]>, byVisitor:Map<string,object[]>, byRef:Map<string,object[]>}} index 点击索引
 * @param {{windowMs:number, model:'last-touch'|'first-touch'}} options 选项
 * @returns {{click:object, gapDays:number}|{reason:string}} 归属结果
 */
export function attributeOne(conversion, index, options) {
  const windowMs = options.windowMs
  let candidates = []
  let matchedBy = null

  if (conversion.clickId) {
    candidates = index.byClickId.get(conversion.clickId) ?? []
    matchedBy = 'click_id'
  }
  if (candidates.length === 0 && conversion.visitorId) {
    candidates = index.byVisitor.get(conversion.visitorId) ?? []
    matchedBy = 'visitor_id'
  }
  if (candidates.length === 0 && conversion.ref) {
    candidates = index.byRef.get(conversion.ref) ?? []
    matchedBy = 'ref'
  }
  if (candidates.length === 0) return { reason: 'no_match_key' }

  const inWindow = candidates.filter((click) => click.tsMs <= conversion.tsMs && conversion.tsMs - click.tsMs <= windowMs)
  if (inWindow.length === 0) return { reason: 'outside_window' }

  const sorted = [...inWindow].sort((a, b) => (a.tsMs - b.tsMs) || (a.index - b.index))
  const click = options.model === 'first-touch' ? sorted[0] : sorted[sorted.length - 1]
  return { click, gapDays: daysBetween(conversion.tsMs - click.tsMs), matchedBy }
}

/**
 * 给点击建三个索引（click_id / visitor_id / ref）。
 * @param {Array<object>} clicks 规范化点击
 * @returns {object} 索引
 */
export function buildClickIndex(clicks) {
  const byClickId = new Map()
  const byVisitor = new Map()
  const byRef = new Map()
  const push = (map, key, value) => {
    if (!key) return
    const list = map.get(key)
    if (list) list.push(value)
    else map.set(key, [value])
  }
  for (const click of clicks) {
    push(byClickId, click.clickId, click)
    push(byVisitor, click.visitorId, click)
    push(byRef, click.ref, click)
  }
  return { byClickId, byVisitor, byRef }
}

/**
 * 算一个渠道的一行指标。除零全部给 null。
 * @param {{clicks:number, conversions:number, revenue:number|null}} input 原始量
 * @returns {{cvr:number|null, revenuePerClick:number|null, revenuePerConversion:number|null}} 指标
 */
export function computeMetrics({ clicks, conversions, revenue }) {
  return {
    cvr: clicks > 0 ? round(conversions / clicks, 4) : null,
    revenuePerClick: revenue !== null && clicks > 0 ? round(revenue / clicks, 2) : null,
    revenuePerConversion: revenue !== null && conversions > 0 ? round(revenue / conversions, 2) : null,
  }
}

/**
 * 四舍五入到指定小数位（避免 0.1+0.2 那种尾巴）。
 * @param {number} value 数值
 * @param {number} digits 小数位
 * @returns {number} 结果
 */
export function round(value, digits = 2) {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/**
 * 按一个归属模型汇总各渠道。
 *
 * @param {Array<object>} clicks 规范化点击
 * @param {Array<object>} conversions 规范化转化
 * @param {{windowMs:number, model:string}} options 选项
 * @returns {{rows:Array<object>, totals:object, attributed:number, unattributed:object, mixedCurrency:boolean, warnings:Array<object>}} 汇总
 */
export function aggregateChannels(clicks, conversions, options) {
  const index = buildClickIndex(clicks)
  const rows = new Map()
  const unattributed = { count: 0, reasons: {} }
  const warnings = []

  const rowOf = (channel) => {
    let row = rows.get(channel)
    if (!row) {
      row = { channel, clicks: 0, conversions: 0, revenueByCurrency: new Map() }
      rows.set(channel, row)
    }
    return row
  }

  for (const click of clicks) rowOf(channelOf(click)).clicks += 1

  let attributed = 0
  for (const conversion of conversions) {
    const result = attributeOne(conversion, index, options)
    if (result.reason) {
      unattributed.count += 1
      unattributed.reasons[result.reason] = (unattributed.reasons[result.reason] ?? 0) + 1
      continue
    }
    attributed += 1
    const row = rowOf(channelOf(result.click))
    row.conversions += 1
    if (conversion.revenue !== null) {
      const currency = conversion.currency ?? 'UNKNOWN'
      row.revenueByCurrency.set(currency, (row.revenueByCurrency.get(currency) ?? 0) + conversion.revenue)
    }
  }

  const output = []
  const allCurrencies = new Set()
  for (const row of rows.values()) {
    const currencies = [...row.revenueByCurrency.keys()]
    for (const currency of currencies) allCurrencies.add(currency)
    let revenue = null
    let currency = null
    let revenueByCurrency = null
    if (currencies.length === 1) {
      revenue = round(row.revenueByCurrency.get(currencies[0]), 2)
      currency = currencies[0]
    } else if (currencies.length > 1) {
      revenueByCurrency = {}
      for (const [code, sum] of row.revenueByCurrency) revenueByCurrency[code] = round(sum, 2)
    }
    output.push({
      channel: row.channel,
      clicks: row.clicks,
      conversions: row.conversions,
      revenue,
      currency,
      revenueByCurrency,
      ...computeMetrics({ clicks: row.clicks, conversions: row.conversions, revenue }),
    })
  }

  const mixedCurrency = allCurrencies.size > 1
  if (mixedCurrency) {
    warnings.push({
      code: 'mixed_currency',
      message: `数据里出现 ${allCurrencies.size} 种币种（${[...allCurrencies].join('/')}），revenue 已置为 null（不做汇率换算）；请按币种拆分后再比较。`,
      severity: 'warn',
    })
  }

  output.sort((a, b) => {
    const revenueA = a.revenue === null ? -Infinity : a.revenue
    const revenueB = b.revenue === null ? -Infinity : b.revenue
    if (revenueB !== revenueA) return revenueB - revenueA
    if (b.conversions !== a.conversions) return b.conversions - a.conversions
    return a.channel.localeCompare(b.channel)
  })

  const totalsClicks = output.reduce((sum, row) => sum + row.clicks, 0)
  const totalsConversions = output.reduce((sum, row) => sum + row.conversions, 0)
  let totalsRevenue = null
  let totalsRevenueByCurrency = null
  if (allCurrencies.size === 1) {
    totalsRevenue = round(output.reduce((sum, row) => sum + (row.revenue ?? 0), 0), 2)
  } else if (allCurrencies.size > 1) {
    totalsRevenueByCurrency = {}
    for (const row of rows.values()) {
      for (const [code, sum] of row.revenueByCurrency) {
        totalsRevenueByCurrency[code] = round((totalsRevenueByCurrency[code] ?? 0) + sum, 2)
      }
    }
  }

  return {
    rows: output,
    totals: {
      clicks: totalsClicks,
      conversions: totalsConversions,
      revenue: totalsRevenue,
      revenueByCurrency: totalsRevenueByCurrency,
      ...computeMetrics({ clicks: totalsClicks, conversions: totalsConversions, revenue: totalsRevenue }),
    },
    attributed,
    unattributed,
    mixedCurrency,
    warnings,
  }
}

/**
 * 生成归因报告（两种归属模型都给）。
 *
 * @param {object} input 输入
 * @param {Array<object>} input.clicks 规范化点击
 * @param {Array<object>} input.conversions 规范化转化
 * @param {number} [input.windowDays] 归因窗口（天）
 * @param {'last-touch'|'first-touch'|'both'} [input.model] 主模型
 * @param {number} [input.lowSampleThreshold] 低样本门槛
 * @returns {object} 报告
 */
export function buildReport(input) {
  const windowDays = normalizeWindowDays(input.windowDays)
  const threshold = Number.isFinite(input.lowSampleThreshold) && input.lowSampleThreshold > 0
    ? Math.round(input.lowSampleThreshold)
    : LOW_SAMPLE_THRESHOLD
  const primaryModel = MODELS.includes(input.model) ? input.model : 'last-touch'
  const windowMs = windowDays * DAY_MS

  const lastTouch = aggregateChannels(input.clicks, input.conversions, { windowMs, model: 'last-touch' })
  const firstTouch = aggregateChannels(input.clicks, input.conversions, { windowMs, model: 'first-touch' })

  const attributed = lastTouch.attributed
  const lowConfidence = attributed < threshold
  const lowConfidenceMessage = lowConfidence
    ? attributed === 0
      ? '没有任何可归因的转化：样本为 0，不能据此判断渠道优劣。请先补齐带 click_id / visitor_id / ref 的点击与转化记录。'
      : `样本不足，不能据此判断渠道优劣（已归因转化 ${attributed} 条，门槛 ${threshold} 条）。再多跑一段时间的数据。`
    : null

  const warnings = [...lastTouch.warnings, ...firstTouch.warnings]
  if (lowConfidence) {
    warnings.push({ code: 'low_sample', message: lowConfidenceMessage, severity: 'warn' })
  }
  if (input.conversions.length === 0) {
    warnings.push({ code: 'no_conversions', message: '一条转化记录都没有：能算点击，但算不出转化率与收入（相关字段为 null）。', severity: 'warn' })
  }

  return {
    ok: true,
    action: 'report',
    methodology: {
      models: MODELS,
      primaryModel,
      windowDays,
      windowBasis: '点击时间 ≤ 转化时间 ≤ 点击时间 + 窗口；超出窗口不算这一跳',
      matching: 'click_id 优先 → visitor_id → ref；都匹配不到记为不可归因',
      dedupe: '同一 click_id 只保留第一条点击',
      lowSampleThreshold: threshold,
      lowSampleLogic: `已归因转化 < ${threshold} 条 → lowConfidence:true（不比较渠道优劣）`,
      noSignificanceTest: '不做统计显著性检验（无置信区间 / 无 p 值），结论只描述这批发数据本身。',
    },
    window: { days: windowDays, ms: windowMs },
    sampleSize: {
      clicks: input.clicks.length,
      conversions: input.conversions.length,
      attributed,
      unattributed: lastTouch.unattributed.count,
      lowConfidence,
      threshold,
    },
    lowConfidence,
    lowConfidenceMessage,
    unattributed: lastTouch.unattributed,
    totals: { 'last-touch': lastTouch.totals, 'first-touch': firstTouch.totals },
    channels: { 'last-touch': lastTouch.rows, 'first-touch': firstTouch.rows },
    warnings,
    notes: [
      `主模型 ${primaryModel}；两种模型的结果都在 channels 里，对比差异能看出「多点触达」有没有被算漏。`,
      'revenue / cvr / 每点击收入 为 null 表示「分母为 0 或收入缺失」，不是 0。',
    ],
  }
}

/**
 * 规范化窗口天数：默认 30，范围 1–730，非法值报错（不默默用一个怪值）。
 * @param {unknown} value 输入
 * @returns {number} 天数
 */
export function normalizeWindowDays(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_WINDOW_DAYS
  const days = Number(value)
  if (!Number.isFinite(days) || days <= 0) {
    throw new AffiliateInputError('invalid_window', `归因窗口必须是正数天数，收到 ${JSON.stringify(value)}`, {
      hint: `默认 ${DEFAULT_WINDOW_DAYS} 天；常见值 7 / 14 / 30 / 90。`,
    })
  }
  if (days > 730) {
    throw new AffiliateInputError('invalid_window', `归因窗口 ${days} 天太长了（超过 2 年），大概率是单位写错`, {
      hint: '如果传的是毫秒，请改成天数；默认 30 天。',
    })
  }
  return Math.round(days * 100) / 100
}
