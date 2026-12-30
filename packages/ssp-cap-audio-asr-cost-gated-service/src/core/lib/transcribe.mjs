/**
 * 转写本体：**先算钱 → 再决定要不要花 → 最后才上传**。
 *
 * 一次 `transcribe()` 的固定顺序（顺序本身就是产品承诺）：
 *   1. 拿输入（file 只 stat、url 才下载）；
 *   2. 零依赖探时长（`lib/probe.mjs`）；探不到就是 `null`，**不猜**；
 *   3. 查单价 × 时长 = 预估美元（`lib/pricing.mjs`）；
 *   4. 闸门：预估 > maxUsd → 返回 `refused`，**provider 一次都不调**；
 *      估不出价（模型没单价 / 时长未知）同样是拒绝，不是「先跑再说」；
 *   5. 只有放行后才读字节、发请求；
 *   6. provider 不可用（没密钥 / 配成 none）或调用失败 → **降级**为本地 metadata 报告，
 *      `degraded: true` + `degradedReason`，`text` 保持空字符串、`transcribed: false`。
 *
 * 也就是说：**任何一条失败路径都不会产出假文本，也不会先花钱再报错。**
 */

import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'

import { probeBuffer, probePath } from './probe.mjs'
import { DEFAULT_PRICES, EPSILON, describePriceTable, estimateUsd, money, resolvePrice, roundUsd } from './pricing.mjs'
import { ProviderError, resolveProvider } from './providers.mjs'

/** 包版本（报告里带出来，便于对齐 issue）。 */
export const VERSION = '0.1.0'

/** 工具名（包名 / patch id / 命名清单 / 这里四处同名）。 */
export const TOOL_NAME = 'audio_asr_probe_and_transcribe'

/** 默认选项；可被 runtime-config 的 config 或调用参数逐字段覆盖。 */
export const DEFAULT_OPTIONS = Object.freeze({
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'whisper-1',
  defaultMaxUsd: 0.25,
  prices: DEFAULT_PRICES,
  timeoutMs: 120000,
  mergeGapSec: 0.8,
  maxSegmentSec: 12,
  language: null,
  speakers: false,
  maxUploadBytes: 25 * 1024 * 1024,
})

/** 已知局限：每次结果都带上，不写在脚注里。 */
export const LIMITATIONS = Object.freeze([
  '时长只从 wav / mp3 / mp4 系（含 m4a、mov）的容器头里读；ogg / flac / webm / aiff 等一律标 unknown，不用文件大小凑数字。',
  'mp3 没有 Xing / VBRI 头时按 CBR 码率推算，标 durationSource=cbr-assumption、exact=false；VBR 文件可能差几秒。',
  '单价表是内置参考值（美元/分钟），不是 provider 账单；真实扣费以 provider 为准，本插件不代扣、不查余额。',
  '余额不足 / 密钥失效时 provider 会返回 401，本插件降级为 metadata 报告并写明原因，不会重试、不会改用别的通道。',
  '不做说话人分离：whisper 系通道没有 diarization，请求 speakers 时会被忽略并在 notes 里说明。',
  'url 输入要整段下载（provider 也需要完整字节），不做 range 流式；播放列表 / HLS 不解。',
  '单文件大小受 provider 限制（OpenAI 25 MB），超过时只给警告不自动切片。',
  '插件不排队也不共享预算：同一时刻的多个调用各自按自己的 maxUsd 判断。',
])

/** 输入/参数错误（与「超预算被拒」严格区分：这类才抛）。 */
export class TranscribeInputError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string}} [init] 附加提示
   */
  constructor(code, message, init = {}) {
    super(message)
    this.name = 'TranscribeInputError'
    this.code = code
    this.hint = init.hint
  }
}

/**
 * 把任意异常整理成给人看的结构（CLI 与工具共用）。
 * @param {unknown} error 任意异常
 * @returns {{code:string,message:string,hint?:string}} 结构化错误
 */
export function describeError(error) {
  if (error instanceof TranscribeInputError) return { code: error.code, message: error.message, hint: error.hint }
  if (error instanceof ProviderError) return { code: error.kind, message: error.message, hint: error.hint }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 读一个数字型选项，兼容驼峰与下划线两种写法。
 * @param {object} raw 原始参数
 * @param {string[]} names 候选字段名（按优先级）
 * @returns {unknown} 找到的值
 */
function pick(raw, names) {
  for (const name of names) {
    if (raw[name] !== undefined && raw[name] !== null) return raw[name]
  }
  return undefined
}

/**
 * 读一个非负数字选项。
 * @param {unknown} value 原始值
 * @param {string} name 选项名（用于报错）
 * @param {{allowZero?:boolean}} [options] 是否允许 0
 * @returns {number|undefined} 数字或 undefined
 */
function readNonNegative(value, name, options = {}) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  const floor = options.allowZero === false ? Number.MIN_VALUE : 0
  if (!Number.isFinite(number) || number < floor) {
    throw new TranscribeInputError('invalid_option', `${name} 必须是非负数字，收到 ${JSON.stringify(value)}`, {
      hint: name.includes('max') ? 'maxUsd 是美元上限，例如 0.1 表示最多花 $0.10' : '时长单位是秒，例如 90',
    })
  }
  return number
}

/**
 * 规整选项：默认值 + 配置 + 调用参数，字段级覆盖；驼峰与下划线都认。
 * @param {object} [raw] 原始选项
 * @returns {object} 规整后的选项
 */
export function normalizeOptions(raw = {}) {
  const prices = { ...DEFAULT_PRICES, ...(raw.prices && typeof raw.prices === 'object' ? raw.prices : {}) }
  const options = {
    ...DEFAULT_OPTIONS,
    ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)),
    prices,
  }
  options.maxUsd = readNonNegative(pick(raw, ['maxUsd', 'max_usd']), 'maxUsd')
  if (options.maxUsd === undefined) options.maxUsd = null
  options.assumeDurationSec = readNonNegative(pick(raw, ['assumeDurationSec', 'assume_duration_sec']), 'assumeDurationSec') ?? null
  const explicitPrice = pick(raw, ['pricePerMinute', 'price_per_minute', 'usdPerMinute', 'usd_per_minute', 'price'])
  options.pricePerMinute = readNonNegative(explicitPrice, 'pricePerMinute') ?? null
  options.language = (() => {
    const value = pick(raw, ['language', 'languageCode', 'language_code'])
    if (value === undefined) return null
    const text = String(value).trim()
    return text === '' ? null : text
  })()
  options.speakers = Boolean(pick(raw, ['speakers', 'diarize']) ?? options.speakers)
  options.model = String(pick(raw, ['model']) ?? options.model)
  options.provider = String(pick(raw, ['provider']) ?? options.provider)
  options.defaultMaxUsd = Number(options.defaultMaxUsd)
  if (!Number.isFinite(options.defaultMaxUsd) || options.defaultMaxUsd < 0) options.defaultMaxUsd = 0.25
  return options
}

/**
 * 规整输入：可以是 `{file}`、`{url}`，也可以直接给一个路径或 http(s) 网址字符串。
 * @param {object|string} input 原始输入
 * @returns {{kind:'file'|'url', value:string, fileName:string}} 规整后的输入
 */
export function normalizeInput(input) {
  let raw = input
  if (typeof raw === 'string') {
    raw = /^https?:\/\//i.test(raw) ? { url: raw } : { file: raw }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TranscribeInputError('invalid_input', 'input 必须是对象（{ file } 或 { url }），或者一个本地路径 / http(s) 网址字符串')
  }
  const file = pick(raw, ['file', 'path', 'filePath', 'file_path'])
  const url = pick(raw, ['url', 'uri'])
  if (file !== undefined && url !== undefined) {
    throw new TranscribeInputError('ambiguous_input', 'file 与 url 只能给一个', { hint: '本地文件用 file，网络地址用 url' })
  }
  if (file === undefined && url === undefined) {
    throw new TranscribeInputError('missing_input', '必须给 file（本地音视频路径）或 url（http/https 地址）', {
      hint: '例如 { file: "./meeting.mp3", maxUsd: 0.05 }',
    })
  }
  if (file !== undefined) {
    const value = String(file)
    if (value.trim() === '') throw new TranscribeInputError('missing_input', 'file 不能是空字符串')
    return { kind: 'file', value, fileName: basename(value) }
  }
  const value = String(url)
  if (!/^https?:\/\//i.test(value)) {
    throw new TranscribeInputError('invalid_url', `url 必须是 http/https 地址，收到 ${value}`, { hint: 'file://、本地路径请用 file 参数' })
  }
  const fileName = (() => {
    try {
      return basename(new URL(value).pathname) || 'remote-audio'
    } catch {
      return 'remote-audio'
    }
  })()
  return { kind: 'url', value, fileName }
}

/**
 * 读输入并探测媒体信息。file 只 stat + 头部 seek，url 必须下载（没有字节就什么都探不到）。
 * @param {{kind:string, value:string, fileName:string}} source 规整后的输入
 * @param {object} options 规整后的选项
 * @returns {Promise<{media:object, bytes:Buffer|null, input:object}>} 媒体信息与（url 情况下）已下载的字节
 */
export async function inspectInput(source, options = {}) {
  if (source.kind === 'file') {
    let stat
    try {
      stat = statSync(source.value)
    } catch (error) {
      throw new TranscribeInputError('file_not_found', `读不到文件 ${source.value}：${error?.code ?? error?.message ?? error}`, {
        hint: '确认路径存在且是文件（目录不行）；相对路径按当前工作目录解析',
      })
    }
    if (stat.isDirectory()) {
      throw new TranscribeInputError('not_a_file', `${source.value} 是目录，不是音视频文件`)
    }
    const media = probePath(source.value)
    media.bytes = stat.size
    return { media, bytes: null, input: { kind: 'file', label: source.value, bytes: stat.size, fileName: source.fileName } }
  }

  // url：先拿到字节才能探时长（没有本地文件可 seek）
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120000
  let response
  try {
    response = await fetch(source.value, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw new TranscribeInputError(aborted ? 'url_timeout' : 'url_unreachable', aborted ? `下载 ${source.value} 超过 ${timeoutMs}ms` : `连不上 ${source.value}：${error?.message ?? error}`, {
      hint: '本地已下载的文件请改用 file 参数（url 模式必须先把整段字节拿下来才能探时长）',
    })
  }
  if (!response.ok) {
    throw new TranscribeInputError('url_http_error', `下载 ${source.value} 返回 ${response.status} ${response.statusText}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  const media = probeBuffer(bytes)
  media.bytes = bytes.length
  return { media, bytes, input: { kind: 'url', label: source.value, bytes: bytes.length, fileName: source.fileName } }
}

/**
 * 只算钱、不转写（CLI `--estimate` 与工具内部都用它）。
 * @param {object|string} input 输入
 * @param {object} [rawOptions] 选项
 * @returns {Promise<object>} 预估结果
 */
export async function estimateJob(input, rawOptions = {}) {
  const options = normalizeOptions(rawOptions)
  const source = normalizeInput(input)
  const { media, input: described } = await inspectInput(source, options)
  return buildEstimate({ media, options, described })
}

/**
 * 由媒体信息 + 选项算出预估与闸门判定（纯函数，测试直接调）。
 * @param {{media:object, options:object, described:object}} params 参数
 * @returns {object} 预估结果
 */
export function buildEstimate({ media, options, described }) {
  const model = options.model
  const price = options.pricePerMinute !== null
    ? { pricePerMinute: options.pricePerMinute, source: 'explicit', priced: true }
    : resolvePrice(model, options.prices)

  const durationSec = media.durationSec !== null && media.durationSec !== undefined
    ? media.durationSec
    : options.assumeDurationSec
  const durationSource = media.durationSec !== null && media.durationSec !== undefined
    ? media.durationSource
    : options.assumeDurationSec !== null
      ? 'caller-assumed'
      : 'unknown'
  // 只有「探测本身是精确的」（media.exact）才算精确：mp3 的 CBR 推算必须老实标成估算
  const exact = durationSource === media.durationSource && Boolean(media.exact)

  const totalUsd = estimateUsd(durationSec ?? null, price.pricePerMinute)
  const maxUsd = options.maxUsd !== null ? options.maxUsd : options.defaultMaxUsd
  const free = price.priced && price.pricePerMinute === 0

  const notes = [...(media.notes ?? [])]
  if (options.assumeDurationSec !== null && (media.durationSec === null || media.durationSec === undefined)) {
    notes.push(`容器头探不到时长，用了调用方给的 assumeDurationSec=${options.assumeDurationSec}s 算钱（这是个假设，不是探测结果）`)
  }
  if (!price.priced) {
    notes.push(`模型 "${model}" 不在单价表里，也没有给 pricePerMinute：估不出价，闸门按「不花钱」处理`)
  }

  return {
    model,
    durationSec: durationSec ?? null,
    durationSource,
    durationExact: Boolean(exact),
    pricePerMinute: price.pricePerMinute,
    priceSource: price.source,
    priced: price.priced,
    free,
    estimateUsd: totalUsd,
    maxUsd,
    media,
    input: described,
    notes,
  }
}

/**
 * 成本闸门：**先判断，再决定要不要花钱**。
 *
 * 判定顺序（每一档都有稳定的 kind，便于程序判断）：
 * 1. `unknown_price`：模型没单价，也不给 pricePerMinute → 不知道多少钱就不花；
 * 2. `unknown_duration`：有单价但时长探不到（且没给 assumeDurationSec）→ 算不出总额就不花；
 * 3. `over_budget`：`estimateUsd > maxUsd`（等于上限放行，容差 1e-9）→ 拒绝；
 * 4. 其余放行；单价为 0 的通道记为 `free`，不吃预算。
 * @param {object} estimate buildEstimate() 的结果
 * @returns {{decision:'allowed'|'refused'|'free', refusal:object|null, allowed:boolean, estimateUsd:number|null, maxUsd:number|null}} 闸门结论
 */
export function gate(estimate) {
  const { estimateUsd: totalUsd, maxUsd, priced, pricePerMinute, durationSec, model } = estimate

  if (!priced) {
    return {
      decision: 'refused',
      allowed: false,
      estimateUsd: null,
      maxUsd,
      refusal: {
        kind: 'unknown_price',
        message: `模型 "${model}" 没有单价，估不出这次要花多少，因此不发起调用`,
        hint: `在插件配置 prices 里补 "${model}": <美元/分钟>，或调用时给 pricePerMinute；确认免费就显式写 0`,
      },
    }
  }
  if (pricePerMinute === 0) {
    return { decision: 'free', allowed: true, estimateUsd: 0, maxUsd, refusal: null }
  }
  if (totalUsd === null || durationSec === null) {
    return {
      decision: 'refused',
      allowed: false,
      estimateUsd: null,
      maxUsd,
      refusal: {
        kind: 'unknown_duration',
        message: '探不到音频时长（容器头里没有时长信息），算不出总额，因此不发起调用',
        hint: '给 assumeDurationSec=<秒> 让调用方自己承担这个数，或先转成 wav / mp3 / mp4 再试',
      },
    }
  }
  if (maxUsd !== null && totalUsd > maxUsd + EPSILON) {
    return {
      decision: 'refused',
      allowed: false,
      estimateUsd: totalUsd,
      maxUsd,
      refusal: {
        kind: 'over_budget',
        message: `预估 ${money(totalUsd)} 超过上限 ${money(maxUsd)}（超出 ${money(roundUsd(totalUsd - maxUsd))}）`,
        hint: `换便宜模型（例如 gpt-4o-mini-transcribe）、先裁短音频，或把 maxUsd 提到 ≥ ${money(totalUsd)}`,
      },
    }
  }
  return { decision: 'allowed', allowed: true, estimateUsd: totalUsd, maxUsd, refusal: null }
}

/**
 * 判断两段文本拼接时要不要空格：中日韩字符之间不加。
 * @param {string} left 左文本
 * @param {string} right 右文本
 * @returns {string} 连接符
 */
function joiner(left, right) {
  const cjk = /[\u3000-\u9fff\uff00-\uffef]/
  return cjk.test(left.slice(-1)) || cjk.test(right.slice(0, 1)) ? '' : ' '
}

/**
 * 分段合并：排序 → 丢掉空段与非法时间 → 把「同一说话人的相邻碎片」并成一段。
 *
 * 三条边界都是为了**保住时间轴**，不是把整段音频糊成一段：
 * 1. 说话人不同不并（`speaker` 字段必须一致，包括都为 undefined）；
 * 2. 间隔超过 `gapSec` 不并（默认 0.8s，说明中间有静音）；
 * 3. 上一段已经以句末标点收尾时不并（默认开），并且合并后总长不超过 `maxSegmentSec`（默认 12s）。
 *    没有第 3 条的话，一段 2 小时的会议录音会被并成一个 2 小时的分段，字幕就没法用了。
 * @param {Array<object>} segments 原始分段
 * @param {{gapSec?:number, maxSegmentSec?:number, breakOnSentenceEnd?:boolean}} [options] 合并口径
 * @returns {Array<object>} 合并后的分段（按 start 升序，时间保留 3 位小数）
 */
export function mergeSegments(segments, options = {}) {
  const gapSec = Number.isFinite(options.gapSec) ? options.gapSec : DEFAULT_OPTIONS.mergeGapSec
  const maxSegmentSec = Number.isFinite(options.maxSegmentSec) ? options.maxSegmentSec : DEFAULT_OPTIONS.maxSegmentSec
  const breakOnSentenceEnd = options.breakOnSentenceEnd !== false
  const cleaned = []
  const list = Array.isArray(segments) ? segments : []
  list.forEach((raw, index) => {
    const start = Number(raw?.start)
    const end = Number(raw?.end)
    const text = typeof raw?.text === 'string' ? raw.text.trim() : ''
    if (text === '' || !Number.isFinite(start) || !Number.isFinite(end)) return
    const from = Math.max(0, start)
    const to = Math.max(from, end)
    const item = { start: from, end: to, text, order: index }
    if (typeof raw?.speaker === 'string' && raw.speaker !== '') item.speaker = raw.speaker
    cleaned.push(item)
  })

  cleaned.sort((a, b) => (a.start === b.start ? a.order - b.order : a.start - b.start))

  const merged = []
  for (const item of cleaned) {
    const last = merged[merged.length - 1]
    const sameSpeaker = last !== undefined && (last.speaker ?? null) === (item.speaker ?? null)
    const gap = last === undefined ? Infinity : item.start - last.end
    const sentenceEnd = last !== undefined && breakOnSentenceEnd && SENTENCE_END.test(last.text)
    const wouldBe = last === undefined ? 0 : Math.max(last.end, item.end) - last.start
    if (last && sameSpeaker && gap <= gapSec + EPSILON && !sentenceEnd && wouldBe <= maxSegmentSec + EPSILON) {
      last.end = Math.max(last.end, item.end)
      last.text = `${last.text}${joiner(last.text, item.text)}${item.text}`
      last.mergedCount += 1
      continue
    }
    merged.push({ ...item, mergedCount: 1 })
  }

  return merged.map((item) => {
    const out = { start: round(item.start, 3), end: round(item.end, 3), text: item.text, mergedCount: item.mergedCount }
    if (item.speaker !== undefined) out.speaker = item.speaker
    return out
  })
}

/** 句末标点（中英混排都算）：出现在上一段末尾时不合并，避免把整段话糊成一段。 */
const SENTENCE_END = /[.!?。！？…：:;；)\]）】」』"']$/

/**
 * 把分段文本拼成整段正文（中文之间不加空格）。
 * @param {Array<object>} segments 分段
 * @returns {string} 正文
 */
export function joinSegmentsText(segments) {
  const list = Array.isArray(segments) ? segments : []
  return list.reduce((acc, segment) => (acc === '' ? segment.text : `${acc}${joiner(acc, segment.text)}${segment.text}`), '').trim()
}

/**
 * 保留 n 位小数。
 * @param {number} value 数值
 * @param {number} digits 位数
 * @returns {number} 规整后的数
 */
function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 组装「降级」结果：只带本地能确认的 metadata，text 永远为空。
 * @param {object} context 上下文
 * @returns {object} 结果
 */
function degradedResult(context) {
  const { estimate, gateResult, options, reason, detail, providerName, notes, limitations } = context
  return {
    tool: TOOL_NAME,
    version: VERSION,
    ok: false,
    transcribed: false,
    degraded: true,
    degradedReason: reason,
    degradedDetail: detail,
    refused: false,
    refusal: null,
    text: '',
    segments: [],
    language: options.language ?? null,
    languageRequested: options.language ?? null,
    speakersRequested: Boolean(options.speakers),
    speakersSupported: false,
    durationSec: estimate.durationSec,
    durationSource: estimate.durationSource,
    model: estimate.model,
    provider: providerName,
    costUsd: 0,
    estimate: {
      usd: estimate.estimateUsd,
      pricePerMinute: estimate.pricePerMinute,
      priceSource: estimate.priceSource,
      priced: estimate.priced,
      priceTable: describePriceTable(options.prices),
    },
    gate: {
      decision: gateResult.decision,
      allowed: gateResult.allowed,
      estimateUsd: gateResult.estimateUsd,
      maxUsd: gateResult.maxUsd,
      spentUsd: 0,
      providerCalled: false,
    },
    media: estimate.media,
    input: estimate.input,
    notes: [...estimate.notes, ...notes],
    limitations,
  }
}

/**
 * 转写一段音视频。**先算钱，再决定花不花**；失败路径一律降级，不产出假文本。
 * @param {object|string} input `{file}` / `{url}` / 路径 / 网址
 * @param {object} [rawOptions] 选项（model / maxUsd / language / speakers / provider / prices …）
 * @returns {Promise<object>} 统一结果对象（ok / refused / degraded 三种结局）
 */
export async function transcribe(input, rawOptions = {}) {
  const options = normalizeOptions(rawOptions)
  const source = normalizeInput(input)
  const { media, bytes, input: described } = await inspectInput(source, options)
  const estimate = buildEstimate({ media, options, described })
  const gateResult = gate(estimate)
  const limitations = [...LIMITATIONS]

  // —— 被拒：一次 provider 都不调，costUsd 记 0 ——
  if (!gateResult.allowed) {
    return {
      tool: TOOL_NAME,
      version: VERSION,
      ok: false,
      transcribed: false,
      degraded: false,
      degradedReason: null,
      refused: true,
      refusal: gateResult.refusal,
      text: '',
      segments: [],
      language: options.language ?? null,
      languageRequested: options.language ?? null,
      speakersRequested: Boolean(options.speakers),
      speakersSupported: false,
      durationSec: estimate.durationSec,
      durationSource: estimate.durationSource,
      model: estimate.model,
      provider: null,
      costUsd: 0,
      estimate: {
        usd: estimate.estimateUsd,
        pricePerMinute: estimate.pricePerMinute,
        priceSource: estimate.priceSource,
        priced: estimate.priced,
        priceTable: describePriceTable(options.prices),
      },
      gate: {
        decision: 'refused',
        allowed: false,
        estimateUsd: gateResult.estimateUsd,
        maxUsd: gateResult.maxUsd,
        spentUsd: 0,
        providerCalled: false,
      },
      media: estimate.media,
      input: described,
      notes: [...estimate.notes, `已在花钱之前拦下：${gateResult.refusal.message}`],
      limitations,
    }
  }

  // —— 放行后才知道 provider 在不在；不在就降级，不假装转写过 ——
  const resolution = resolveProvider(options)
  if (!resolution.provider) {
    return degradedResult({
      estimate,
      gateResult,
      options,
      reason: resolution.reason,
      detail: resolution.detail,
      providerName: null,
      notes: ['没有可用 provider，只返回本地 metadata；需要转写请配密钥或把 provider 设成 fake 做离线演示'],
      limitations,
    })
  }

  const provider = resolution.provider
  const supportsSpeakers = provider.supportsSpeakers === true
  const notes = []
  if (options.speakers && !supportsSpeakers) {
    notes.push(`provider "${provider.name}" 不支持说话人分离，speakers=true 被忽略，segments 里不会有 speaker 字段`)
  }

  let out
  try {
    const payload = bytes ?? readFileSync(source.value)
    if (payload.length === 0) {
      return degradedResult({
        estimate,
        gateResult,
        options,
        reason: 'empty_input',
        detail: '输入是 0 字节，没有任何可转写的内容',
        providerName: provider.name,
        notes: ['空输入不发起调用：没有音频就没有转写，text 保持为空'],
        limitations,
      })
    }
    if (payload.length > options.maxUploadBytes) {
      notes.push(`文件 ${(payload.length / 1048576).toFixed(1)} MB 超过建议上限 ${(options.maxUploadBytes / 1048576).toFixed(0)} MB，provider 可能直接 4xx`)
    }
    out = await provider.run({
      bytes: payload,
      fileName: described.fileName,
      language: options.language ?? undefined,
      model: options.model,
      durationSec: estimate.durationSec,
      speakers: Boolean(options.speakers),
    })
  } catch (error) {
    const info = describeError(error)
    const reason = info.code === 'network' || info.code === 'aborted' ? 'network' : 'provider_error'
    return degradedResult({
      estimate,
      gateResult,
      options,
      reason,
      detail: `${info.message}${info.hint ? `（${info.hint}）` : ''}`,
      providerName: provider.name,
      notes: ['provider 调用失败，没有拿到文本；costUsd 记 0（本次没有成功的计费调用），下面是本地能确认的 metadata'],
      limitations,
    })
  }

  const segments = mergeSegments(out?.segments ?? [], { gapSec: options.mergeGapSec, maxSegmentSec: options.maxSegmentSec })
  const text = (typeof out?.text === 'string' && out.text.trim() !== '' ? out.text.trim() : joinSegmentsText(segments))
  const spentUsd = gateResult.decision === 'free' ? 0 : (estimate.estimateUsd ?? 0)

  return {
    tool: TOOL_NAME,
    version: VERSION,
    ok: true,
    transcribed: true,
    degraded: false,
    degradedReason: null,
    refused: false,
    refusal: null,
    text,
    segments,
    language: out?.language ?? options.language ?? null,
    languageRequested: options.language ?? null,
    speakersRequested: Boolean(options.speakers),
    speakersSupported: supportsSpeakers,
    durationSec: estimate.durationSec,
    durationSource: estimate.durationSource,
    model: out?.model ?? options.model,
    provider: provider.name,
    costUsd: roundUsd(spentUsd),
    estimate: {
      usd: estimate.estimateUsd,
      pricePerMinute: estimate.pricePerMinute,
      priceSource: estimate.priceSource,
      priced: estimate.priced,
      priceTable: describePriceTable(options.prices),
    },
    gate: {
      decision: gateResult.decision,
      allowed: true,
      estimateUsd: gateResult.estimateUsd,
      maxUsd: gateResult.maxUsd,
      spentUsd: roundUsd(spentUsd),
      providerCalled: true,
    },
    media: estimate.media,
    input: described,
    notes: [...estimate.notes, ...notes],
    limitations,
  }
}
