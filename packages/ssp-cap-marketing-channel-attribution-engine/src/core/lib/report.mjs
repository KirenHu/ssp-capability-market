/**
 * 动作分发：一次调用 = 一个动作。四个动作全部**纯本地**：不联网、不埋点、不写盘。
 *
 * - `link`    生成带 UTM / 子渠道的落地链接（不覆盖已有 utm，冲突进 conflicts）
 * - `parse`   解析一条 URL 的归因字段
 * - `report`  读本地点击/转化记录，出两种归属（last-touch / first-touch）的渠道报表
 * - `compare` 两个渠道或两段时间的描述性对比（样本不足就明说不足）
 */

import { buildLink, parseLink } from './utm.mjs'
import { normalizeEvents } from './events.mjs'
import { buildReport, LIMITATIONS, DEFAULT_WINDOW_DAYS, LOW_SAMPLE_THRESHOLD, MODELS } from './attribute.mjs'
import { buildCompare } from './compare.mjs'
import { AffiliateInputError } from './errors.mjs'

/** 包版本（包名 / 工具名 / 版本号各出现一次）。 */
export const VERSION = '0.1.0'

/** 标准工具标识。 */
export const TOOL_NAME = 'channel_attribution'

/** 支持的动作。 */
export const ACTIONS = ['link', 'parse', 'report', 'compare']

/** 默认参数配置。 */
export const DEFAULTS = {
  windowDays: DEFAULT_WINDOW_DAYS,
  model: 'last-touch',
  lowSampleThreshold: LOW_SAMPLE_THRESHOLD,
  defaultCurrency: null,
}

/** 不变量：本插件永远只读、永远不联网（写进每次结果，方便审计）。 */
export const GUARANTEES = {
  network: false,
  tracking: false,
  writesFiles: false,
  thirdPartyAnalytics: false,
}

/**
 * 执行一个动作。
 *
 * @param {'link'|'parse'|'report'|'compare'} action 动作
 * @param {object} input 输入（各动作字段见 README）
 * @param {object} [config] 默认配置
 * @returns {object} 结果（纯 JSON）
 */
export function runAction(action, input = {}, config = {}) {
  if (!ACTIONS.includes(action)) {
    throw new AffiliateInputError('invalid_action', `不认识的动作 ${JSON.stringify(action)}`, {
      hint: `可选：${ACTIONS.join(' / ')}`,
    })
  }
  const settings = { ...DEFAULTS, ...config }

  if (action === 'link') {
    return envelope(action, buildLink(input))
  }
  if (action === 'parse') {
    return envelope(action, parseLink(input))
  }

  // report / compare 共用事件规范化
  const payload = input.events ?? input.events_json ?? input.records ?? (input.clicks || input.conversions
    ? { clicks: input.clicks, conversions: input.conversions }
    : null)
  if (payload === null || payload === undefined) {
    throw new AffiliateInputError('missing_events', `${action} 动作需要事件数据`, {
      hint: '传 events（数组 / JSON / JSONL 字符串），或 clicks + conversions 两个数组。CLI 可用 --events <文件>。',
    })
  }
  const normalized = normalizeEvents(payload, { defaultCurrency: input.defaultCurrency ?? settings.defaultCurrency })
  const shared = {
    counts: normalized.counts,
    skipped: normalized.skipped.slice(0, 50),
  }

  if (action === 'report') {
    const report = buildReport({
      clicks: normalized.clicks,
      conversions: normalized.conversions,
      windowDays: input.windowDays ?? settings.windowDays,
      model: input.model ?? settings.model,
      lowSampleThreshold: input.lowSampleThreshold ?? settings.lowSampleThreshold,
    })
    return envelope(action, {
      ...shared,
      ...report,
      warnings: [...normalized.warnings, ...report.warnings],
      limitations: LIMITATIONS,
    })
  }

  const compare = buildCompare({
    clicks: normalized.clicks,
    conversions: normalized.conversions,
    by: input.by,
    sides: input.sides,
    windowDays: input.windowDays ?? settings.windowDays,
    model: input.model ?? settings.model,
    lowSampleThreshold: input.lowSampleThreshold ?? settings.lowSampleThreshold,
  })
  return envelope(action, {
    ...shared,
    ...compare,
    warnings: [...normalized.warnings, ...compare.warnings],
    limitations: LIMITATIONS,
  })
}

/**
 * 统一信封：每个结果都带 tool/version/action/ok 与两条不变量。
 * @param {string} action 动作
 * @param {object} payload 动作结果
 * @returns {object} 结果
 */
function envelope(action, payload) {
  return {
    tool: TOOL_NAME,
    version: VERSION,
    action,
    ok: payload.ok !== false,
    readOnly: true,
    guarantees: GUARANTEES,
    ...payload,
  }
}

export { LIMITATIONS, MODELS, LOW_SAMPLE_THRESHOLD }
