/**
 * 成本与 token：**训练 token = 样本数 × 平均长度 × 轮数**，三档各自写明假设。
 *
 * 口径（README / 报告 / 测试三处一致）：
 * - `trainTokens = samples × avgTokens × epochs`；
 * - 模板与特殊 token 的余量用 `paddingPct` 乘上去（不隐式加，写在假设里）；
 * - 评测 token 只在调用方给了 `evalSamples` 时才算，且明写「评测 runs × evalTokens」；
 * - 单价从本地配置读（元/百万 token 或 元/千 token），**读不到就是 `unknown`、`total: null`，
 *   绝不填 0**——token 数照给（那部分是确定的），只有钱是未知的。
 *
 * 三档不是「拍脑袋乘系数」，而是三套**可复核的假设**（见 `TIER_SPECS` 的说明）：
 * - 最省（lean）：只训 1 轮、不加余量、不含评测 —— 下限，通常不够收敛；
 * - 推荐（recommended）：按配置轮数、模板余量 10%、含评测 —— 正常打法；
 * - 保守（conservative）：多训 1 轮、余量 25%、单价上浮 20% —— 重跑与调价的最坏情况。
 */

/** 未知标记：未知就是字符串，不是 0。 */
export const UNKNOWN = 'unknown'

/** 支持的计价方式。 */
export const PRICING_MODES = Object.freeze(['per_1m_tokens', 'per_1k_tokens'])

/** 默认计价配置：全空 = 没配 = unknown。 */
export const DEFAULT_PRICING = Object.freeze({
  mode: '',
  pricePer1MTokens: null,
  pricePer1kTokens: null,
  currency: 'CNY',
})

/** 三档的默认假设。 */
export const DEFAULT_TIERS = Object.freeze({
  leanEpochs: 1,
  recommendedPaddingPct: 0.1,
  conservativeExtraEpochs: 1,
  conservativePaddingPct: 0.25,
  conservativePricePaddingPct: 0.2,
})

/** 三档的 id 与中文名（报告与测试共用，避免措辞漂移）。 */
export const TIER_LABELS = Object.freeze({
  lean: '最省',
  recommended: '推荐',
  conservative: '保守',
})

/**
 * 取第一个有值的字段（兼容驼峰/下划线）。
 * @param {object} raw 原始配置
 * @param {string[]} names 候选字段
 * @returns {unknown} 值
 */
function pick(raw, names) {
  for (const name of names) {
    if (raw && raw[name] !== undefined && raw[name] !== null) return raw[name]
  }
  return undefined
}

/**
 * 读一个价格数字（允许 0；负数/非数字报错）。
 * @param {unknown} value 原值
 * @param {string} field 字段名
 * @returns {number|null} 价格
 */
function readPrice(value, field) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) {
    const error = new Error(`${field} 必须是非负数字（元），收到 ${JSON.stringify(value)}`)
    error.code = 'invalid_price'
    throw error
  }
  return number
}

/**
 * 规整计价配置。
 * @param {object} [raw] 配置
 * @returns {object} 规整结果（含 configured / unknownReason）
 */
export function normalizePricing(raw = {}) {
  const pricePer1MTokens = readPrice(pick(raw, ['pricePer1MTokens', 'price_per_1m_tokens', 'per1MTokens', 'per1m', '百万token单价']), 'pricePer1MTokens')
  const pricePer1kTokens = readPrice(pick(raw, ['pricePer1kTokens', 'price_per_1k_tokens', 'per1kTokens', 'per1k', '千token单价']), 'pricePer1kTokens')
  const currency = String(pick(raw, ['currency', '币种']) ?? DEFAULT_PRICING.currency)
  const rawMode = pick(raw, ['mode', 'pricingMode', 'unit', '计价方式'])
  let mode = rawMode === undefined || rawMode === '' ? '' : String(rawMode).toLowerCase().replaceAll('-', '_')
  if (mode !== '' && !PRICING_MODES.includes(mode)) {
    const error = new Error(`pricing.mode 只支持 ${PRICING_MODES.join(' / ')}，收到 ${JSON.stringify(rawMode)}`)
    error.code = 'invalid_pricing_mode'
    throw error
  }
  if (mode === '') {
    if (pricePer1MTokens !== null && pricePer1kTokens !== null) {
      const error = new Error('pricing 同时配了 pricePer1MTokens 与 pricePer1kTokens，必须用 mode 指明按哪个计')
      error.code = 'ambiguous_pricing'
      throw error
    }
    if (pricePer1MTokens !== null) mode = 'per_1m_tokens'
    else if (pricePer1kTokens !== null) mode = 'per_1k_tokens'
  }
  const unitPrice = mode === 'per_1m_tokens' ? pricePer1MTokens : mode === 'per_1k_tokens' ? pricePer1kTokens : null
  const configured = mode !== '' && unitPrice !== null
  const unknownReason = configured
    ? null
    : mode === ''
      ? '没配单价（pricing.pricePer1MTokens 与 pricing.pricePer1kTokens 都是空的）'
      : `配了 ${mode} 但对应单价是空的`

  return { mode: mode === '' ? null : mode, pricePer1MTokens, pricePer1kTokens, unitPrice, currency, configured, unknownReason }
}

/**
 * 保留 6 位小数（微元）。
 * @param {number} value 数值
 * @returns {number} 结果
 */
export function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

/**
 * 读一个非负整数参数。
 * @param {unknown} value 原值
 * @param {string} name 名字
 * @param {number} fallback 默认
 * @returns {number} 结果
 */
function nonNegativeInt(value, name, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) {
    const error = new Error(`${name} 必须是非负数，收到 ${JSON.stringify(value)}`)
    error.code = 'invalid_option'
    throw error
  }
  return number
}

/**
 * 规整成本输入：样本数、平均长度、轮数、评测规模。
 * @param {object} raw 原始参数（来自动作参数或配置）
 * @param {object} [defaults] 配置默认值
 * @returns {object} 规整后的基数
 */
export function normalizeCostInput(raw = {}, defaults = {}) {
  const samples = nonNegativeInt(pick(raw, ['samples', 'sampleCount', '样本数']), 'samples', defaults.samples ?? 0)
  const avgTokens = nonNegativeInt(pick(raw, ['avgTokens', 'averageTokens', 'avgLengthTokens', '平均长度', '平均token']), 'avgTokens', defaults.avgTokens ?? 400)
  const epochs = nonNegativeInt(pick(raw, ['epochs', '轮数']), 'epochs', defaults.epochs ?? 3)
  const evalSamples = nonNegativeInt(pick(raw, ['evalSamples', 'evalCount', '评测样本数']), 'evalSamples', defaults.evalSamples ?? 0)
  const evalRuns = nonNegativeInt(pick(raw, ['evalRuns', '评测轮次']), 'evalRuns', defaults.evalRuns ?? 1)
  const evalAvgTokens = nonNegativeInt(pick(raw, ['evalAvgTokens', '评测平均长度']), 'evalAvgTokens', defaults.evalAvgTokens ?? avgTokens)
  if (avgTokens <= 0 && samples > 0) {
    const error = new Error('avgTokens 必须大于 0（没有平均长度就算不出 token 数）')
    error.code = 'invalid_option'
    throw error
  }
  return { samples, avgTokens, epochs, evalSamples, evalRuns, evalAvgTokens }
}

/**
 * 算一档的 token 与钱。
 * @param {object} params 参数
 * @param {object} params.base 规整后的成本基数
 * @param {string} params.id 档位 id
 * @param {number} params.epochs 轮数
 * @param {number} params.paddingPct 模板/特殊 token 余量
 * @param {boolean} params.includeEval 是否含评测
 * @param {number} params.pricePaddingPct 单价上浮
 * @param {object} params.pricing 规整后的计价
 * @param {string[]} [params.extraAssumptions] 额外假设说明
 * @returns {object} 单档结果
 */
export function costTier(params) {
  const { base, id, epochs, paddingPct, includeEval, pricePaddingPct, pricing, extraAssumptions = [] } = params
  const padding = 1 + paddingPct
  const trainTokens = Math.ceil(base.samples * base.avgTokens * epochs * padding)
  const evalTokens = includeEval && base.evalSamples > 0
    ? Math.ceil(base.evalSamples * base.evalAvgTokens * base.evalRuns * padding)
    : 0
  const totalTokens = trainTokens + evalTokens
  const assumptions = [
    `训练 token = ${base.samples} 样本 × ${base.avgTokens} token/样本 × ${epochs} 轮${paddingPct > 0 ? ` × (1+${Math.round(paddingPct * 100)}% 模板余量)` : ''}`,
    includeEval
      ? (base.evalSamples > 0
        ? `评测 token = ${base.evalSamples} 样本 × ${base.evalAvgTokens} token × ${base.evalRuns} 轮`
        : '不含评测：调用方没给 evalSamples')
      : '不含评测：这一档只算训练',
    ...extraAssumptions,
  ]

  if (!pricing.configured) {
    return {
      id,
      label: TIER_LABELS[id] ?? id,
      epochs,
      paddingPct,
      includeEval,
      pricePaddingPct,
      assumptions,
      tokens: { train: trainTokens, eval: evalTokens, total: totalTokens },
      price: null,
      cost: { status: UNKNOWN, currency: pricing.currency, total: null, formula: null, unknowns: [{ field: 'pricing', why: pricing.unknownReason ?? '没配单价' }] },
      note: 'token 数算得出来，钱是 unknown：不填 0',
    }
  }

  const unitPrice = pricing.unitPrice * (1 + pricePaddingPct)
  const divisor = pricing.mode === 'per_1m_tokens' ? 1e6 : 1e3
  const total = round6((totalTokens / divisor) * unitPrice)
  const unitLabel = pricing.mode === 'per_1m_tokens' ? '百万 token' : '千 token'
  return {
    id,
    label: TIER_LABELS[id] ?? id,
    epochs,
    paddingPct,
    includeEval,
    pricePaddingPct,
    assumptions,
    tokens: { train: trainTokens, eval: evalTokens, total: totalTokens },
    price: round6(unitPrice),
    cost: {
      status: 'ok',
      currency: pricing.currency,
      total,
      unit: pricing.mode,
      unitLabel,
      unitPrice: round6(unitPrice),
      pricePaddingPct,
      formula: `${totalTokens} token ÷ ${divisor === 1e6 ? '1,000,000' : '1,000'} × ¥${round6(unitPrice)}/${unitLabel} = ¥${total}`,
      unknowns: [],
    },
    note: pricePaddingPct > 0 ? `单价已按保守假设上浮 ${Math.round(pricePaddingPct * 100)}%` : null,
  }
}

/**
 * 算出最省 / 推荐 / 保守三档。
 * @param {object} options 选项
 * @param {object} options.base 规整后的成本基数（normalizeCostInput 的结果）
 * @param {object} options.pricing 规整后的计价（normalizePricing 的结果）
 * @param {object} [options.tiers] 三档假设（DEFAULT_TIERS 覆盖）
 * @returns {object} 三档报告
 */
export function costTiers({ base, pricing, tiers = {} }) {
  const leanEpochs = Number(tiers.leanEpochs ?? DEFAULT_TIERS.leanEpochs)
  const recommendedPaddingPct = Number(tiers.recommendedPaddingPct ?? DEFAULT_TIERS.recommendedPaddingPct)
  const conservativeExtraEpochs = Number(tiers.conservativeExtraEpochs ?? DEFAULT_TIERS.conservativeExtraEpochs)
  const conservativePaddingPct = Number(tiers.conservativePaddingPct ?? DEFAULT_TIERS.conservativePaddingPct)
  const conservativePricePaddingPct = Number(tiers.conservativePricePaddingPct ?? DEFAULT_TIERS.conservativePricePaddingPct)

  const lean = costTier({
    base,
    id: 'lean',
    epochs: Math.max(1, Math.min(leanEpochs, base.epochs || leanEpochs)),
    paddingPct: 0,
    includeEval: false,
    pricePaddingPct: 0,
    pricing,
    extraAssumptions: ['只训 1 轮、不加模板余量：这是下限，通常不够收敛'],
  })
  const recommended = costTier({
    base,
    id: 'recommended',
    epochs: base.epochs,
    paddingPct: recommendedPaddingPct,
    includeEval: true,
    pricePaddingPct: 0,
    pricing,
    extraAssumptions: [`按配置的 ${base.epochs} 轮训练，模板/特殊 token 余量 ${Math.round(recommendedPaddingPct * 100)}%`],
  })
  const conservative = costTier({
    base,
    id: 'conservative',
    epochs: base.epochs + conservativeExtraEpochs,
    paddingPct: conservativePaddingPct,
    includeEval: true,
    pricePaddingPct: conservativePricePaddingPct,
    pricing,
    extraAssumptions: [
      `多训 ${conservativeExtraEpochs} 轮（一次没训好要重跑）`,
      `模板余量 ${Math.round(conservativePaddingPct * 100)}%`,
      `单价上浮 ${Math.round(conservativePricePaddingPct * 100)}%（平台调价 / 重跑风险）`,
    ],
  })

  return {
    status: pricing.configured ? 'ok' : UNKNOWN,
    currency: pricing.currency,
    pricing: { mode: pricing.mode, unitPrice: pricing.unitPrice, configured: pricing.configured, unknownReason: pricing.unknownReason },
    base,
    tiers: [lean, recommended, conservative],
    range: pricing.configured
      ? { low: lean.cost.total, high: conservative.cost.total, recommended: recommended.cost.total }
      : { low: null, high: null, recommended: null },
    notes: [
      '三档不是系数：每档的训练轮数、模板余量、单价上浮都写在 assumptions 里，可逐项复核',
      pricing.configured ? '单价来自本地配置，不是任何平台的实时报价' : '单价没配 → 钱标 unknown（token 数照给）',
      '只算训练与评测 token，不含上传/存储/排队等平台可能另收的费用',
    ],
  }
}

/**
 * 把成本渲染成短句。
 * @param {object} tier 单档结果
 * @returns {string} 文本
 */
export function tierMoney(tier) {
  if (!tier) return UNKNOWN
  if (tier.cost.status === UNKNOWN || tier.cost.total === null) return UNKNOWN
  const symbol = tier.cost.currency === 'CNY' ? '¥' : `${tier.cost.currency} `
  return `${symbol}${Number(tier.cost.total).toFixed(4)}`
}
