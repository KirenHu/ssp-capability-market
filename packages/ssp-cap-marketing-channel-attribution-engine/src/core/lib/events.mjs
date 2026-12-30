/**
 * 事件输入：把调用方给的「点击 / 转化」记录统一成规范结构。
 *
 * 输入允许三种形态（都是本地数据，不联网、不埋点）：
 * - 事件数组：`[{...}, {...}]`
 * - JSON 字符串：`'[{"..."}]'`
 * - JSONL 字符串（每行一个 JSON 对象，允许空行与 `#` 注释行）
 * 也接受 `{ events: [...] }` / `{ clicks: [...], conversions: [...] }` 这种分包写法。
 *
 * 原则：**认不出来的记录不猜、不静默丢**——进 `skipped[]` 并写原因，报告里会统计。
 */

import { parseTimestamp } from './time.mjs'
import { AffiliateInputError } from './errors.mjs'

/** 归为「转化」的事件名（其余按点击处理）。 */
const CONVERSION_WORDS = new Set(['conversion', 'convert', 'purchase', 'order', 'paid', 'pay', 'signup', 'sign_up', 'register', 'lead', 'subscribe', 'checkout'])

/**
 * 解析 JSON 或 JSONL 字符串。
 * @param {string} text 文本
 * @returns {Array<object>} 记录数组
 */
export function parseJsonLines(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return []
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    // 整段 JSON（数组，或单个对象，或 {events:[...]}）
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed
      if (parsed && typeof parsed === 'object') return [parsed]
    } catch (error) {
      // 继续尝试按 JSONL 解析（有些导出文件是「每行一个对象」但首行恰好是 {）
    }
  }
  const records = []
  const errors = []
  const lines = String(text ?? '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line === '' || line.startsWith('#')) continue
    try {
      const value = JSON.parse(line)
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value)
      else errors.push({ line: i + 1, message: '不是 JSON 对象' })
    } catch (error) {
      errors.push({ line: i + 1, message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (errors.length > 0 && records.length === 0) {
    throw new AffiliateInputError('invalid_events', `事件数据解析失败：第 ${errors[0].line} 行不是合法 JSON（${errors[0].message}）`, {
      hint: 'JSONL 要每行一个 JSON 对象；整段 JSON 要包在 [] 里。',
      details: { errors: errors.slice(0, 10) },
    })
  }
  return records
}

/**
 * 把各种输入形态拆成原始记录数组。
 * @param {unknown} payload 输入
 * @returns {{records:Array<object>, warnings:Array<object>}} 记录与输入层警告
 */
export function extractRecords(payload) {
  const warnings = []
  if (payload === null || payload === undefined) return { records: [], warnings }

  if (typeof payload === 'string') {
    const parsed = parseJsonLines(payload)
    // 字符串里可能是 `{"events":[...]}` 这种分包写法：只有一条且像分包，就按对象再拆一层
    if (parsed.length === 1 && isWrapper(parsed[0])) return extractRecords(parsed[0])
    return { records: parsed, warnings }
  }

  if (Array.isArray(payload)) return { records: payload, warnings }

  if (typeof payload === 'object') {
    if (Array.isArray(payload.events)) return { records: payload.events, warnings }
    if (Array.isArray(payload.clicks) || Array.isArray(payload.conversions)) {
      const clicks = (payload.clicks ?? []).map((record) => ({ ...record, type: record.type ?? 'click' }))
      const conversions = (payload.conversions ?? []).map((record) => ({ ...record, type: record.type ?? 'conversion' }))
      return { records: [...clicks, ...conversions], warnings }
    }
    if (isEventRecord(payload)) return { records: [payload], warnings }
  }

  throw new AffiliateInputError('invalid_events', '事件数据形态不认识：需要数组、JSON/JSONL 字符串，或 { events | clicks+conversions }', {
    hint: '例：{ "action": "report", "events": [{"type":"click","ts":"2026-01-01","channel":"wechat"}] }',
  })
}

/**
 * 判断一个对象是不是「分包」（含 events / clicks / conversions 数组）。
 * @param {any} value 值
 * @returns {boolean} 是否分包
 */
function isWrapper(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && (Array.isArray(value.events) || Array.isArray(value.clicks) || Array.isArray(value.conversions))
}

/**
 * 判断一个对象像不像一条事件记录（有类型或时间字段）。
 * @param {object} value 值
 * @returns {boolean} 是否像事件
 */
function isEventRecord(value) {
  return Boolean(value) && typeof value === 'object'
    && ['type', 'event', 'kind', 'ts', 'time', 'timestamp', 'revenue', 'value', 'amount'].some((key) => key in value)
}

/**
 * 判断一条原始记录是点击还是转化。
 * @param {object} record 原始记录
 * @returns {'click'|'conversion'} 类型
 */
export function detectType(record) {
  const word = String(record.type ?? record.event ?? record.kind ?? record.name ?? '').trim().toLowerCase()
  if (CONVERSION_WORDS.has(word)) return 'conversion'
  if (word === 'click' || word === 'view' || word === 'impression' || word === 'visit') return 'click'
  if (record.revenue !== undefined || record.value !== undefined || record.amount !== undefined) return 'conversion'
  return 'click'
}

/**
 * 取字符串字段（空串按 null 处理）。
 * @param {object} record 记录
 * @param {string[]} keys 候选键
 * @returns {string|null} 值
 */
function pickText(record, keys) {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return null
}

/**
 * 取数值字段。
 * @param {object} record 记录
 * @param {string[]} keys 候选键
 * @returns {number|null} 数值
 */
function pickNumber(record, keys) {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  }
  return null
}

/**
 * 规范化一批事件记录。
 *
 * @param {unknown} payload 输入（数组 / JSON / JSONL / {events|clicks+conversions}）
 * @param {{defaultCurrency?:string}} [options] 选项
 * @returns {object} { clicks, conversions, skipped, counts, warnings }
 */
export function normalizeEvents(payload, options = {}) {
  const { records, warnings } = extractRecords(payload)
  const clicks = []
  const conversions = []
  const skipped = []
  const seenClickIds = new Set()

  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      skipped.push({ index, reason: 'not_an_object' })
      continue
    }
    const type = detectType(record)
    const tsMs = parseTimestamp(record.ts ?? record.time ?? record.timestamp ?? record.at ?? record.date)
    if (tsMs === null) {
      skipped.push({ index, type, reason: 'invalid_ts', raw: record.ts ?? record.time ?? record.timestamp ?? null })
      continue
    }

    if (type === 'conversion') {
      const conversion = {
        index,
        tsMs,
        clickId: pickText(record, ['click_id', 'clickId', 'clickid', 'cid']),
        visitorId: pickText(record, ['visitor_id', 'visitorId', 'visitor', 'uid', 'user_id', 'userId']),
        ref: pickText(record, ['ref', 'ref_code', 'refCode']),
        revenue: pickNumber(record, ['revenue', 'value', 'amount', 'price']),
        currency: pickText(record, ['currency', 'cur']) ?? (options.defaultCurrency ? String(options.defaultCurrency).toUpperCase() : null),
      }
      conversions.push(conversion)
      continue
    }

    const clickId = pickText(record, ['click_id', 'clickId', 'clickid', 'cid'])
    if (clickId !== null) {
      if (seenClickIds.has(clickId)) {
        skipped.push({ index, type: 'click', reason: 'duplicate_click_id', clickId })
        continue
      }
      seenClickIds.add(clickId)
    }
    clicks.push({
      index,
      tsMs,
      channel: pickText(record, ['channel', 'utm_source', 'source', 'campaign_channel']),
      source: pickText(record, ['utm_source', 'source']),
      medium: pickText(record, ['utm_medium', 'medium']),
      campaign: pickText(record, ['utm_campaign', 'campaign']),
      content: pickText(record, ['utm_content', 'content']),
      term: pickText(record, ['utm_term', 'term']),
      ref: pickText(record, ['ref', 'ref_code', 'refCode']),
      clickId,
      visitorId: pickText(record, ['visitor_id', 'visitorId', 'visitor', 'uid', 'user_id', 'userId']),
      url: pickText(record, ['url', 'page', 'path']),
    })
  }

  if (skipped.length > 0) {
    warnings.push({
      code: 'events_skipped',
      message: `有 ${skipped.length} 条记录被跳过（原因见 skipped[]：时间不合法 / 重复 click_id / 不是对象）。跳过的不参与统计。`,
      severity: 'warn',
    })
  }

  return {
    clicks,
    conversions,
    skipped,
    counts: {
      input: records.length,
      clicks: clicks.length,
      conversions: conversions.length,
      skipped: skipped.length,
    },
    warnings,
  }
}
