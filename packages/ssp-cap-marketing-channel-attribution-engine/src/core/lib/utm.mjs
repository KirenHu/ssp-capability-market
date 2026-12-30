/**
 * UTM / 推广链接：生成与解析。
 *
 * 三条硬规矩（任务的验收点，也是实际投放最容易踩的坑）：
 * 1) **不覆盖已有 utm**：落地页常常已经被运营手动贴过 `utm_source`，脚本再贴一遍就会把人工数据冲掉。
 *    所以默认 `keepExisting=true`：冲突不改、只记进 `conflicts`；要覆盖必须显式 `keepExisting:false`
 *    并把每一条覆盖记进 `overwritten`。
 * 2) **值必须编码**：渠道名里有空格、`&`、中文，都要交给 `URLSearchParams` 编码，不能手拼字符串。
 * 3) **`ref` 用短码，不放明文用户 ID**：`ref` 是写进 URL、会进 Referer、会被截图外发的字段。
 *    传进来的如果不是短码，就做 sha256 → base36 取 8 位，URL 里永远只有短码（且同一 ID 永远同码）。
 */

import { createHash } from 'node:crypto'

import { AffiliateInputError } from './errors.mjs'

/** 五个标准 UTM 参数（顺序固定，便于报告对齐）。 */
export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']

/** 本插件自己的推广参数（短码推荐人）。 */
export const REF_KEY = 'ref'

/** 认作「已经是短码」的形状：4–12 位小写字母数字，不含分隔符。 */
const SHORT_CODE_RE = /^[a-z0-9]{4,12}$/

/** 短码长度（sha256 → base36 后截取）。 */
export const REF_CODE_LENGTH = 8

/**
 * 从一个标识派生短码（确定性：同一输入永远同一码）。
 * 已经是短码形状的直接用，不再二次哈希（否则调用方给的码会变）。
 * @param {string} raw 原始标识（可能是用户 ID / 邮箱 / 姓名拼音）
 * @returns {{code:string, hashed:boolean, algorithm:string|null}} 短码信息
 */
export function shortRef(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') throw new AffiliateInputError('invalid_ref', 'ref 不能是空字符串', { hint: '要么不传 ref，要么给一个标识。' })
  if (SHORT_CODE_RE.test(value)) return { code: value, hashed: false, algorithm: null }
  const digest = createHash('sha256').update(value, 'utf8').digest()
  let n = 0n
  for (const byte of digest) n = (n << 8n) | BigInt(byte)
  const base36 = n.toString(36)
  return { code: base36.slice(0, REF_CODE_LENGTH).padStart(REF_CODE_LENGTH, '0'), hashed: true, algorithm: 'sha256→base36[0:8]' }
}

/**
 * 生成带 UTM / 子渠道的落地链接。
 *
 * @param {object} input 输入
 * @param {string} input.url 原始落地页地址（http/https）
 * @param {string} [input.channel] 渠道名（中文名也行，会编码）；给了就默认填 utm_source
 * @param {string} [input.source] utm_source（优先于 channel）
 * @param {string} [input.medium] utm_medium（默认 referral）
 * @param {string} [input.campaign] utm_campaign
 * @param {string} [input.content] utm_content（同一渠道的 A/B 素材）
 * @param {string} [input.term] utm_term
 * @param {string} [input.ref] 推荐人标识（明文会自动转短码）
 * @param {Record<string,string>} [input.extra] 额外参数（如 sub 子渠道）
 * @param {boolean} [input.keepExisting=true] 是否保留已有 utm（默认 true：绝不覆盖）
 * @returns {object} { url, added, preserved, conflicts, overwritten, ref, warnings, notes }
 */
export function buildLink(input = {}) {
  const keepExisting = input.keepExisting !== false
  const rawUrl = String(input.url ?? '').trim()
  if (!rawUrl) {
    throw new AffiliateInputError('invalid_url', '缺少 url：link 动作需要落地页地址', {
      hint: '例：{ "action": "link", "url": "https://example.com/pricing", "channel": "微信" }',
    })
  }

  let target
  try {
    target = new URL(rawUrl)
  } catch (error) {
    throw new AffiliateInputError('invalid_url', `URL 不合法：${rawUrl}`, {
      hint: '要写全，例如 https://example.com/pricing（需要 http/https 前缀）', cause: error,
    })
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new AffiliateInputError('invalid_url', `只支持 http/https：${target.protocol}//${target.host}`, {
      hint: '推广链接要落到网页；app scheme、file://、mailto 不在范围内。',
    })
  }

  const desired = {}
  const source = input.source ?? input.channel
  if (source) desired.utm_source = String(source)
  if (input.medium) desired.utm_medium = String(input.medium)
  else if (source) desired.utm_medium = 'referral'
  if (input.campaign) desired.utm_campaign = String(input.campaign)
  if (input.content) desired.utm_content = String(input.content)
  if (input.term) desired.utm_term = String(input.term)

  const refInfo = input.ref === undefined || input.ref === null || String(input.ref).trim() === ''
    ? null
    : shortRef(input.ref)
  if (refInfo) desired[REF_KEY] = refInfo.code

  const warnings = []
  const extra = input.extra ?? {}
  for (const [key, value] of Object.entries(extra)) {
    const name = String(key).trim()
    if (!name) {
      throw new AffiliateInputError('invalid_param_name', 'extra 里有空参数名', { hint: '参数名不能为空字符串。' })
    }
    if (/\s/.test(name)) {
      throw new AffiliateInputError('invalid_param_name', `extra 参数名不能含空格：${name}`, { hint: '用下划线或短横线，例如 sub_channel。' })
    }
    if (UTM_KEYS.includes(name) || name === REF_KEY) {
      throw new AffiliateInputError('invalid_param_name', `extra 里不要放 ${name}：请用对应的一级参数`, {
        hint: 'utm_* 与 ref 有专门的参数位，放 extra 会和冲突检测打架。',
      })
    }
    desired[name] = String(value)
  }

  if (Object.keys(desired).length === 0) {
    throw new AffiliateInputError('missing_channel', '什么都没给：至少给 channel / source / campaign / ref 之一', {
      hint: '例：{ "url": "...", "channel": "小红书" }。不带任何归因参数的链接没有分析价值。',
    })
  }

  const added = {}
  const preserved = {}
  const conflicts = []
  const overwritten = []
  const alreadyPresent = []

  for (const [key, value] of Object.entries(desired)) {
    const existing = target.searchParams.get(key)
    if (existing === null) {
      target.searchParams.set(key, value)
      added[key] = value
      continue
    }
    if (existing === value) {
      alreadyPresent.push(key)
      continue
    }
    // 值不同 = 冲突
    if (keepExisting) {
      conflicts.push({ key, existing, requested: value, kept: 'existing' })
    } else {
      target.searchParams.set(key, value)
      overwritten.push({ key, from: existing, to: value })
    }
  }

  for (const key of [...new Set([...target.searchParams.keys()])]) {
    if (desired[key] === undefined) {
      const all = target.searchParams.getAll(key)
      preserved[key] = all.length > 1 ? all : all[0]
    }
  }

  if (conflicts.length > 0) {
    warnings.push({
      code: 'utm_conflict',
      message: `原链接已有 ${conflicts.map((item) => `${item.key}=${item.existing}`).join('、')}，已保留原值、没有覆盖（要覆盖请显式传 keepExisting:false）。`,
      severity: 'warn',
    })
  }
  if (refInfo?.hashed) {
    warnings.push({
      code: 'ref_hashed',
      message: `ref 已转成短码 ${refInfo.code}（${refInfo.algorithm}），URL 里不含明文推荐人标识。`,
      severity: 'info',
    })
  }
  if (input.keepExisting === false && overwritten.length > 0) {
    warnings.push({
      code: 'utm_overwritten',
      message: `keepExisting:false 已覆盖 ${overwritten.length} 个已有参数：${overwritten.map((item) => item.key).join('、')}。`,
      severity: 'warn',
    })
  }

  // URLSearchParams 默认把空格序列化成 `+`；投放平台里 `+` 常被当成字面加号。
  // 这里统一改成 `%20`（解码结果完全一样，但不会有歧义）。
  target.search = target.searchParams.toString().replace(/\+/g, '%20')

  return {
    ok: true,
    url: target.toString(),
    added,
    preserved,
    conflicts,
    overwritten,
    alreadyPresent,
    ref: refInfo ? { code: refInfo.code, hashed: refInfo.hashed, algorithm: refInfo.algorithm } : null,
    channel: input.channel ?? input.source ?? null,
    campaign: input.campaign ?? null,
    warnings,
    notes: [
      '参数值全部经 URLSearchParams 编码后把空格统一成 %20（&→%26、中文→UTF-8 百分号），不手拼字符串。',
      keepExisting ? '默认 keepExisting=true：已有 utm 一律保留，冲突只报不改。' : '本次显式 keepExisting=false：已有 utm 被覆盖，覆盖清单见 overwritten。',
    ],
  }
}

/**
 * 解析一条 URL 的归因字段。
 *
 * @param {object|string} input 输入（{url} 或直接给 URL 字符串）
 * @returns {object} 解析结果（含 attribution / utmPresent / missingUtm / warnings）
 */
export function parseLink(input) {
  const rawUrl = typeof input === 'string' ? input : String(input?.url ?? '')
  const warnings = []
  if (!rawUrl.trim()) {
    throw new AffiliateInputError('invalid_url', '缺少 url：parse 动作需要一条 URL', { hint: '例：{ "action": "parse", "url": "https://example.com/?utm_source=x" }' })
  }
  let target
  try {
    target = new URL(rawUrl.trim())
  } catch (error) {
    throw new AffiliateInputError('invalid_url', `URL 不合法：${rawUrl}`, {
      hint: '要写全，例如 https://example.com/pricing?utm_source=wechat', cause: error,
    })
  }

  const params = {}
  const duplicates = {}
  for (const key of new Set(target.searchParams.keys())) {
    const values = target.searchParams.getAll(key)
    params[key] = values.length > 1 ? values : values[0]
    if (values.length > 1) duplicates[key] = values
  }

  const pick = (key) => {
    const value = target.searchParams.get(key)
    return value === null || value === '' ? null : value
  }
  const attribution = {
    source: pick('utm_source'),
    medium: pick('utm_medium'),
    campaign: pick('utm_campaign'),
    content: pick('utm_content'),
    term: pick('utm_term'),
    ref: pick(REF_KEY),
    channel: pick('utm_source') ?? pick(REF_KEY),
  }

  const utmPresent = UTM_KEYS.filter((key) => pick(key) !== null)
  const missingUtm = UTM_KEYS.filter((key) => pick(key) === null)

  if (utmPresent.length === 0 && attribution.ref === null) {
    warnings.push({ code: 'no_utm', message: '这条 URL 没有任何 utm_* 或 ref 参数，无法归因到渠道。', severity: 'warn' })
  } else if (utmPresent.length === 0) {
    warnings.push({ code: 'ref_only', message: '这条 URL 只有 ref 短码、没有 utm_*：渠道要靠 ref 反查映射表才能确定。', severity: 'info' })
  }
  if (attribution.ref && !SHORT_CODE_RE.test(attribution.ref)) {
    warnings.push({
      code: 'plaintext_ref',
      message: `ref=${attribution.ref} 不像短码（可能把明文用户 ID 贴进了 URL）：会进 Referer 与截图，建议改用短码。`,
      severity: 'warn',
    })
  }
  if (duplicates.utm_source) {
    warnings.push({ code: 'duplicate_param', message: `utm_source 出现了 ${duplicates.utm_source.length} 次，取值以第一次为准。`, severity: 'warn' })
  }

  return {
    ok: true,
    url: target.toString(),
    origin: target.origin,
    path: target.pathname || '/',
    params,
    duplicates,
    attribution,
    utmPresent,
    missingUtm,
    isAffiliateLink: utmPresent.length > 0 || attribution.ref !== null,
    warnings,
    notes: ['parse 只读 URL 本身，不查任何外部映射表（不联网）。'],
  }
}
