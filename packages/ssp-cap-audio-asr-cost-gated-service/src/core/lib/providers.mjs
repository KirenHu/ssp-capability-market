/**
 * provider 层：真正「把音视频送去转写」的地方，**只负责一次调用**，不碰预算与账本。
 *
 * 两个实现：
 * - `openai`：任何 OpenAI 兼容的 `POST {baseUrl}/audio/transcriptions`（`response_format=verbose_json`），
 *   这是本插件默认的唯一真实通道；没有密钥就**不发请求**，由上层降级。
 * - `fake`：确定性假 provider，给测试与演示用（不联网、不花钱、结果可断言）。
 *
 * 约定：`run()` 成功返回 `{text, segments, language, model, costUsd?}`；失败**抛** ProviderError，
 * 由上层决定「降级为 metadata 还是报错」——provider 自己不吞异常（吞掉就会变成「假装转写过」）。
 */

/** provider 不可用/调用失败时的结构化错误。 */
export class ProviderError extends Error {
  /**
   * @param {'no_bytes'|'network'|'auth'|'http'|'parse'|'aborted'} kind 错误种类
   * @param {string} message 人话
   * @param {{status?:number, hint?:string, cause?:unknown}} [init] 附加信息
   */
  constructor(kind, message, init = {}) {
    super(message)
    this.name = 'ProviderError'
    this.kind = kind
    this.status = init.status
    this.hint = init.hint
    this.cause = init.cause
  }
}

/** 文件名后缀 → MIME（上传时给 provider 的 content-type）。 */
const MIME_BY_EXTENSION = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aiff: 'audio/aiff',
  amr: 'audio/amr',
}

/**
 * 按文件名猜 MIME。
 * @param {string} [fileName] 文件名或 URL 路径
 * @returns {string} MIME（认不出给 application/octet-stream）
 */
export function guessMime(fileName) {
  if (!fileName) return 'application/octet-stream'
  const clean = String(fileName).split('?')[0].split('#')[0]
  const extension = clean.includes('.') ? clean.split('.').pop().toLowerCase() : ''
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream'
}

/**
 * 规整 API 根地址：去掉尾部斜杠；没写版本段（/v1）就补上。
 * @param {string} [baseUrl] 原始地址
 * @returns {string} 规整后的地址
 */
export function normalizeBaseUrl(baseUrl) {
  const raw = String(baseUrl ?? 'https://api.openai.com/v1').trim() || 'https://api.openai.com/v1'
  const trimmed = raw.replace(/\/+$/, '')
  return /\/v\d+[a-z0-9]*$/i.test(trimmed) ? trimmed : `${trimmed}/v1`
}

/**
 * 把 verbose_json 的响应（或纯文本响应）规整成统一形状。
 * @param {string} body 响应体
 * @param {object} meta 上下文（durationSec、model）
 * @returns {{text:string, segments:Array<object>, language:string|null}} 规整后的结果
 */
export function normalizeProviderPayload(body, meta = {}) {
  const raw = String(body ?? '').trim()
  if (raw === '') return { text: '', segments: [], language: null }

  let parsed
  let isJson = true
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 有的中转站直接回纯文本（response_format=text）：当成一段无时间戳的文本，别硬编时间
    isJson = false
  }
  if (!isJson) {
    const end = Number.isFinite(meta.durationSec) ? meta.durationSec : 0
    return { text: raw, segments: [{ start: 0, end, text: raw }], language: null }
  }

  const text = typeof parsed.text === 'string' ? parsed.text : ''
  const language = typeof parsed.language === 'string' && parsed.language !== 'unknown' ? parsed.language : null
  const segments = []
  if (Array.isArray(parsed.segments)) {
    for (const segment of parsed.segments) {
      const start = Number(segment?.start)
      const end = Number(segment?.end)
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue
      const line = typeof segment.text === 'string' ? segment.text.trim() : ''
      if (line === '') continue
      const item = { start, end, text: line }
      if (typeof segment.speaker === 'string' && segment.speaker !== '') item.speaker = segment.speaker
      segments.push(item)
    }
  }
  // 没有分段但有全文：给一段覆盖全程的时间轴，仍然标明来自纯文本
  if (segments.length === 0 && text !== '') {
    const end = Number.isFinite(meta.durationSec) ? meta.durationSec : 0
    segments.push({ start: 0, end, text })
  }
  return { text, segments, language }
}

/**
 * 造一个 OpenAI 兼容的转写 provider。
 * @param {{baseUrl?:string, apiKey?:string, model?:string, timeoutMs?:number}} [config] 配置
 * @returns {{name:string, requiresKey:boolean, run:Function}} provider
 */
export function createOpenAICompatibleProvider(config = {}) {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const apiKey = String(config.apiKey ?? '')
  const defaultModel = config.model ?? 'whisper-1'
  const timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 120000

  return {
    name: 'openai',
    requiresKey: true,
    /**
     * 调一次 `/audio/transcriptions`。
     * @param {{bytes:Buffer, fileName:string, language?:string, model?:string, durationSec?:number}} request 请求
     * @returns {Promise<object>} 规整后的结果
     */
    async run(request) {
      if (!apiKey) throw new ProviderError('auth', '没有 API 密钥，未发出请求', { hint: '设置 ASR_API_KEY / OPENAI_API_KEY，或插件配置 apiKey' })
      if (!request.bytes || request.bytes.length === 0) {
        throw new ProviderError('no_bytes', '待转写内容是 0 字节，未发出请求')
      }
      const model = request.model ?? defaultModel
      const form = new FormData()
      form.append('model', model)
      form.append('response_format', 'verbose_json')
      if (request.language) form.append('language', String(request.language).toLowerCase())
      const blob = new Blob([request.bytes], { type: guessMime(request.fileName) })
      form.append('file', blob, request.fileName || `audio.${guessMime(request.fileName).split('/')[1] ?? 'bin'}`)

      const url = `${baseUrl}/audio/transcriptions`
      let response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        throw new ProviderError(aborted ? 'aborted' : 'network', aborted ? `请求超过 ${timeoutMs}ms 被中断` : `连不上 ${url}：${error?.message ?? error}`, {
          hint: '网络不通时本插件会降级为本地 metadata 报告，不会假造文本',
          cause: error,
        })
      }

      const body = await response.text().catch(() => '')
      if (!response.ok) {
        const hint = response.status === 401 ? '密钥无效或余额不足（欠费时 OpenAI 兼容网关常返回 401 Invalid token）' : undefined
        throw new ProviderError('http', `${url} 返回 ${response.status} ${response.statusText}${body ? `：${body.slice(0, 300)}` : ''}`, {
          status: response.status,
          hint,
        })
      }
      try {
        return normalizeProviderPayload(body, { durationSec: request.durationSec, model })
      } catch (error) {
        throw new ProviderError('parse', `响应解析失败：${error?.message ?? error}`, { cause: error })
      }
    },
  }
}

/**
 * 造一个确定性的假 provider：不联网、不花钱、分段可断言。
 *
 * 给测试与「离线演示」用：同样的输入永远得到同样的输出。
 * @param {{text?:string, language?:string, segments?:Array<object>, model?:string, perSegmentSec?:number, fail?:Error}} [config] 预设结果
 * @returns {{name:string, requiresKey:boolean, calls:number, run:Function}} provider
 */
export function createFakeProvider(config = {}) {
  const perSegmentSec = Number.isFinite(config.perSegmentSec) ? config.perSegmentSec : 2
  const provider = {
    name: 'fake',
    requiresKey: false,
    /** 假 provider 可以声明「我支持说话人分离」，用来测 speaker 透传与保留。 */
    supportsSpeakers: config.supportsSpeakers === true,
    /** 被调用了几次——预算闸门的测试靠它证明「一次都没调」。 */
    calls: 0,
    /**
     * 假装转写。
     * @param {{durationSec?:number, language?:string, model?:string}} request 请求
     * @returns {Promise<object>} 固定形状的结果
     */
    async run(request = {}) {
      provider.calls += 1
      if (config.fail) throw config.fail
      if (Array.isArray(config.segments) && config.segments.length > 0) {
        const text = config.text ?? config.segments.map((segment) => segment.text).join(' ')
        return { text, segments: config.segments.map((segment) => ({ ...segment })), language: config.language ?? request.language ?? null, model: config.model ?? request.model ?? 'fake' }
      }
      const duration = Number.isFinite(request.durationSec) && request.durationSec > 0 ? request.durationSec : perSegmentSec * 2
      const count = Math.max(1, Math.round(duration / perSegmentSec))
      const segments = []
      for (let index = 0; index < count; index += 1) {
        const start = round2(index * perSegmentSec)
        const end = round2(Math.min(duration, (index + 1) * perSegmentSec))
        segments.push({ start, end, text: config.text ? `${config.text} ${index + 1}` : `第 ${index + 1} 段` })
      }
      return {
        text: segments.map((segment) => segment.text).join(' '),
        segments,
        language: config.language ?? request.language ?? 'zh',
        model: config.model ?? request.model ?? 'fake',
      }
    },
  }
  return provider
}

/**
 * 保留 2 位小数。
 * @param {number} value 数值
 * @returns {number} 两位小数
 */
function round2(value) {
  return Math.round(value * 100) / 100
}

/**
 * 决定这次用哪个 provider：可用就返回实例，不可用就返回原因（交给上层降级）。
 *
 * 顺序：显式 `providerInstance` > `provider: 'fake'` > `provider: 'openai'`（需密钥）> `provider: 'none'`。
 * @param {object} options 规整后的选项（含 provider / apiKey / baseUrl / model / timeoutMs）
 * @returns {{provider:object|null, reason:string|null, detail:string|null}} 解析结果
 */
export function resolveProvider(options = {}) {
  if (options.providerInstance) {
    return { provider: options.providerInstance, reason: null, detail: null }
  }
  const kind = String(options.provider ?? 'openai').toLowerCase()
  if (kind === 'none') {
    return { provider: null, reason: 'no_provider', detail: '配置里 provider 是 none：只出本地 metadata，不做转写' }
  }
  if (kind === 'fake') {
    return { provider: createFakeProvider(options.fakeOptions ?? {}), reason: null, detail: null }
  }
  if (kind === 'openai') {
    // 空字符串视作「没配」，才轮到环境变量；否则 patch 里的 apiKey: '' 会把 env 永久挡住
    const apiKey = String(options.apiKey || process.env.ASR_API_KEY || process.env.OPENAI_API_KEY || '')
    if (apiKey === '') {
      return {
        provider: null,
        reason: 'no_api_key',
        detail: '没有 API 密钥（ASR_API_KEY / OPENAI_API_KEY 都没设，插件配置 apiKey 也为空）：不发请求',
      }
    }
    return {
      provider: createOpenAICompatibleProvider({ baseUrl: options.baseUrl, apiKey, model: options.model, timeoutMs: options.timeoutMs }),
      reason: null,
      detail: null,
    }
  }
  return { provider: null, reason: 'no_provider', detail: `未知的 provider "${kind}"：只支持 openai / fake / none` }
}
