/**
 * 单价表与成本预估：**成本闸门的唯一算钱入口**。
 *
 * 口径（README / CLI / 工具 / 测试四处必须一致）：
 * - 单位是 **美元 / 音频分钟**；`estimateUsd = durationSec / 60 × pricePerMinute`。
 * - 表里没有、调用方也没给单价的模型 → `priced: false`，**不许瞎猜一个价**，
 *   闸门据此拒绝花钱（`refused.kind = 'unknown_price'`），要跑就显式给 `pricePerMinute`。
 * - 免费模型（`pricePerMinute === 0`，例如本地 faster-whisper、测试用 fake）不参与预算拒绝。
 *
 * 表里的数字取自各 provider 的公开报价量级（OpenAI 音频转写按分钟计费），
 * **不是账单承诺**：真实扣费以 provider 为准，本插件只做「开跑前拦一下」。
 */

/** 预置单价表（美元 / 分钟）。可在 runtime-config 的 prices 里整体或逐项覆盖。 */
export const DEFAULT_PRICES = Object.freeze({
  'whisper-1': 0.006,
  'gpt-4o-transcribe': 0.006,
  'gpt-4o-mini-transcribe': 0.003,
  // 自建（faster-whisper / whisper.cpp）：不按分钟收钱
  local: 0,
  // 测试与演示用的确定性假 provider：不花钱
  fake: 0,
})

/** 单价表的单位说明（报告里带出去，避免读数的人误以为按秒）。 */
export const PRICE_UNIT = 'USD/分钟'

/** 金额比较容差：1e-9 美元，只为抵掉浮点噪声，不改变「等于上限放行」的口径。 */
export const EPSILON = 1e-9

/**
 * 查一个模型的单价。
 * @param {string} model 模型名
 * @param {object} [prices] 覆盖用的单价表（默认用 DEFAULT_PRICES）
 * @returns {{pricePerMinute:number|null, source:'table'|'overrides'|'missing', priced:boolean}} 单价查询结果
 */
export function resolvePrice(model, prices = {}) {
  const overrides = prices && Object.keys(prices).length > 0 ? prices : {}
  if (model && Object.prototype.hasOwnProperty.call(overrides, model)) {
    const value = Number(overrides[model])
    if (Number.isFinite(value) && value >= 0) {
      return { pricePerMinute: value, source: 'overrides', priced: true }
    }
    return { pricePerMinute: null, source: 'missing', priced: false }
  }
  if (model && Object.prototype.hasOwnProperty.call(DEFAULT_PRICES, model)) {
    return { pricePerMinute: DEFAULT_PRICES[model], source: 'table', priced: true }
  }
  return { pricePerMinute: null, source: 'missing', priced: false }
}

/**
 * 由时长与单价算预估金额。
 * @param {number|null} durationSec 时长（秒）；null = 探不到，返回 null
 * @param {number|null} pricePerMinute 单价（美元/分钟）；null = 查不到，返回 null
 * @returns {number|null} 预估美元，保留 6 位小数；任一项不可知则 null
 */
export function estimateUsd(durationSec, pricePerMinute) {
  if (durationSec === null || durationSec === undefined || !Number.isFinite(durationSec) || durationSec < 0) return null
  if (pricePerMinute === null || pricePerMinute === undefined || !Number.isFinite(pricePerMinute) || pricePerMinute < 0) return null
  return roundUsd((durationSec / 60) * pricePerMinute)
}

/**
 * 四舍五入到 6 位小数（美元）。
 * @param {number} value 金额
 * @returns {number} 规整后的金额
 */
export function roundUsd(value) {
  return Math.round(value * 1e6) / 1e6
}

/**
 * 把美元金额渲染成人能读的短串：0 → `$0`，1 美元以下保留 4 位（分币级也看得见），以上 2 位。
 * @param {number|null|undefined} value 金额
 * @returns {string} 文本
 */
export function money(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '$?'
  if (value === 0) return '$0'
  if (Math.abs(value) < 1) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

/**
 * 把单价表渲染成一行，便于放进报告（按单价从高到低）。
 * @param {object} [prices] 单价表
 * @returns {string} 文本
 */
export function describePriceTable(prices = DEFAULT_PRICES) {
  return Object.entries(prices)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([model, price]) => `${model} ${money(Number(price))}/分钟`)
    .join(' · ')
}
