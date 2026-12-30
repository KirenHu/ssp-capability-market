'use strict'

/**
 * kczx-dify-management — Dify 中台适配层。
 *
 * 这一层只做三件事，全部是可替换的薄壳，拿到真实中台接口后只改这里：
 *   1. 地址收敛：把「10.1.2.3」「10.1.2.3:8080/v1」这类写法补全成合法 URL；
 *   2. 拉列表：GET {baseUrl}{listPath}，把各种常见返回形状收敛成统一候选行；
 *   3. 调对话：POST {requestUrl}，把各种常见返回形状收敛成 answer。
 *
 * 关于「按 Dify 官方假设」：Dify 的服务 API 没有「列出全部应用」的公开端点，
 * 应用列表属于控制台 API（/console/api/apps，用控制台令牌）。而单个应用的对话
 * 走该应用自己的 /v1/chat-messages + 应用密钥。两者鉴权模型不同，所以：
 *   - 列表请求用 state.token（鉴权方式 state.authMode）；
 *   - 每条智能体各自带 requestUrl + apiKey。
 * 中台若把这两件事合并（一条令牌全通、对话也是同一地址下按 appId 区分），
 * 只要把 listPath / requestUrl 填对、authMode 选 bearer 即可，无需改代码。
 */

/** 中台地址里没写协议时补的默认协议。 */
const DEFAULT_SCHEME = 'http://'

/** Dify 单个应用的对话端点（相对中台地址的默认值）。 */
export const DEFAULT_CHAT_PATH = '/v1/chat-messages'

/** workflow 型应用的服务端点：不是 chat-messages，参数也不是 query。 */
export const DEFAULT_WORKFLOW_PATH = '/v1/workflows/run'

/** 文本补全型应用的服务端点。 */
export const DEFAULT_COMPLETION_PATH = '/v1/completion-messages'

/** 默认列表路径：Dify 控制台的应用列表。 */
export const DEFAULT_LIST_PATH = '/console/api/apps'

/** 拉列表时一次要多少条（Dify 控制台分页参数）。 */
const LIST_PAGE_LIMIT = 100

/** 自动翻页的上限：防止 `has_more` 永远为 true 的中台把我们拖进死循环。 */
const MAX_LIST_PAGES = 50

/** 错误响应体只留这么一点，够看清原因又不把日志灌满。 */
const ERROR_SNIPPET_LIMIT = 300

/** 适配层错误：带稳定 code，供接口层映射 HTTP 状态与界面提示。 */
export class DifyError extends Error {
  /**
   * @param {string} code - 稳定错误码。
   * @param {string} message - 中文可读消息。
   * @param {object} [details] - 额外诊断信息（状态码、原文片段等）。
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'DifyError'
    this.code = code
    this.details = details
  }
}

/**
 * 收敛中台地址：去空白、补协议、去尾部斜杠。
 * @param {unknown} raw - 用户输入，可能是「10.1.2.3」「http://a.b:8080/」。
 * @returns {string} 规范化后的地址；空输入返回空串。
 * @throws {DifyError} 补全后仍不是合法 URL 时抛 bad_base_url。
 */
export function normalizeBaseUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') return ''
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) ? value : `${DEFAULT_SCHEME}${value}`
  let url
  try {
    url = new URL(withScheme)
  } catch {
    throw new DifyError('bad_base_url', `中台地址不合法：${value}`, { value })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DifyError('bad_base_url', `中台地址只支持 http/https：${value}`, { value })
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path}`
}

/**
 * 拼出完整请求地址：`base + path`，并容忍 path 里有没有前导斜杠。
 * @param {string} baseUrl - 已规范化的中台地址。
 * @param {string} path - 接口路径（可以是绝对 URL，那时直接用）。
 * @returns {string} 完整 URL。
 */
export function joinUrl(baseUrl, path) {
  const tail = typeof path === 'string' ? path.trim() : ''
  if (/^https?:\/\//i.test(tail)) return tail
  const normalizedTail = tail === '' ? '' : tail.startsWith('/') ? tail : `/${tail}`
  return `${baseUrl.replace(/\/+$/, '')}${normalizedTail}`
}

/**
 * 从一段 Cookie 串里取某个名字的值（浏览器 DevTools 里复制出来的那串）。
 * @param {string} cookie - 形如 `a=1; b=2` 的 Cookie 串。
 * @param {string} name - 要取的 cookie 名。
 * @returns {string} 值；没有就空串。
 */
export function cookieValue(cookie, name) {
  if (typeof cookie !== 'string' || cookie === '') return ''
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() !== name) continue
    return part.slice(eq + 1).trim()
  }
  return ''
}

/**
 * 收拾一段被粘进来的 Cookie：去掉换行/制表（DevTools 复制常带）、去尾部多余分号。
 * @param {unknown} raw - 用户粘贴的内容。
 * @returns {string} 可以用作 Cookie 头的单行串。
 */
export function normalizeCookie(raw) {
  const value = typeof raw === 'string' ? raw : ''
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/;+$/, '')
    .trim()
}

/**
 * 按鉴权方式生成请求头。
 *
 * `cookie` 这种是给「Dify 控制台 API」用的：控制台的应用列表认会话 Cookie，
 * 不认裸 Bearer。用户从浏览器复制的那串里通常还混着统计 cookie（Hm_lvt_* 等），
 * 服务端会忽略，所以整串原样带上去最省事；同时若能拆出 access_token，
 * 再补一个 Authorization: Bearer，兼顾既读 cookie 也读 header 的部署。
 *
 * @param {object} state - 含 token / authMode 的状态。
 * @param {string} [overrideToken] - 覆盖令牌（每条智能体自带的密钥优先）。
 * @returns {Record<string, string>} 请求头。
 */
export function authHeaders(state, overrideToken) {
  const token = typeof overrideToken === 'string' && overrideToken !== '' ? overrideToken : state.token
  const headers = { accept: 'application/json' }
  if (token === '') return headers
  switch (state.authMode) {
    case 'x-app-key':
      headers.authorization = `Bearer ${token}`
      headers['x-app-key'] = token
      return headers
    case 'cookie': {
      const cookie = normalizeCookie(token)
      if (cookie === '') return headers
      // 只贴了 access_token 的值（没有 name=value 形状）时，补成标准 cookie。
      headers.cookie = cookie.includes('=') ? cookie : `access_token=${cookie}`
      const accessToken = cookieValue(cookie, 'access_token') || (cookie.includes('=') ? '' : cookie)
      if (accessToken !== '') headers.authorization = `Bearer ${accessToken}`
      // 关键：Dify 控制台 API 认了 Cookie 之后还会校验 CSRF —— 只带 Cookie 会 401
      //「CSRF token is missing or invalid」。前端就是把 csrf_token cookie 原样回填到
      // X-CSRF-Token 头里，这里照做（只带 Cookie 不带头 = 实测 401，带上 = 200）。
      const csrf = cookieValue(cookie, 'csrf_token')
      if (csrf !== '') headers['x-csrf-token'] = csrf
      return headers
    }
    case 'none':
      return headers
    case 'bearer':
    default:
      headers.authorization = `Bearer ${token}`
      return headers
  }
}

/**
 * 对话请求头：**永远优先用这条智能体自己的应用密钥**（Dify 服务 API 认
 * `Authorization: Bearer app-xxx`）。只有该智能体没配密钥时，才退回全局鉴权
 * —— 那是「中台一条令牌全通」的部署形态。
 *
 * 这里刻意不复用 `authHeaders` 的 cookie 分支：把控制台 Cookie 当应用密钥发过去
 * 是错的（一个是人，一个是应用，两套身份）。
 *
 * @param {object} state - 全局状态（只在没有应用密钥时用）。
 * @param {string} apiKey - 该智能体的应用密钥。
 * @returns {Record<string, string>} 请求头。
 */
export function chatHeaders(state, apiKey) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  const key = normalizeApiKey(apiKey)
  if (key !== '') {
    headers.authorization = `Bearer ${key}`
    return headers
  }
  return Object.assign(headers, authHeaders(state))
}

/**
 * 收敛用户粘贴的应用密钥。
 *
 * 从 Dify「访问 API」页复制时最常见的两种污染：①连带把 `Bearer ` 前缀一起复制，
 * 我们再拼一次就变成 `Bearer Bearer app-x` → 401；②首尾夹引号/空白/换行。
 * 这里统一剥掉，避免把「复制手误」误报成「密钥失效」。
 *
 * @param {unknown} raw - 原始密钥。
 * @returns {string} 干净的密钥；空输入返回空串。
 */
export function normalizeApiKey(raw) {
  let key = typeof raw === 'string' ? raw.trim() : ''
  // 循环剥离：污染可能叠加出现（`Bearer "app-x"` / `"Bearer app-x"`），
  // 一次性的顺序处理只能修掉其中一种，所以每轮都重扫一遍，直到不再变化。
  for (let round = 0; round < 5; round += 1) {
    const before = key
    // 去首尾成对引号（"app-x" / 'app-x'）
    if (key.length >= 2) {
      const first = key[0]
      const last = key[key.length - 1]
      if ((first === '"' || first === "'") && last === first) key = key.slice(1, -1).trim()
    }
    if (/^bearer\s+/i.test(key)) key = key.replace(/^bearer\s+/i, '').trim()
    // 复制时可能把整行 header 带进来：「Authorization: Bearer app-x」
    if (/^authorization\s*:/i.test(key)) key = key.replace(/^authorization\s*:/i, '').trim()
    if (key === before) break
  }
  return key
}

/**
 * 合并调用方的取消信号与超时信号。
 * @param {AbortSignal|undefined} outer - 工具执行给的信号。
 * @param {number} timeoutMs - 超时毫秒。
 * @returns {AbortSignal} 合并后的信号。
 */
function combineSignal(outer, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!outer) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([outer, timeout])
  return outer
}

/** 从响应体里截一段可读文本，供错误消息使用。 */
async function snippetOf(response) {
  try {
    const raw = await response.text()
    const flat = raw.replace(/\s+/g, ' ').trim()
    return flat.length > ERROR_SNIPPET_LIMIT ? `${flat.slice(0, ERROR_SNIPPET_LIMIT)}…` : flat
  } catch {
    return ''
  }
}

/**
 * 读一个 JSON 响应；非 2xx 归成 DifyError(http_status)。
 *
 * 这里承担三件「把服务端错误翻成能动手的建议」的活：
 * - CSRF：只带 Cookie 不带头 → Dify 报 "CSRF token is missing or invalid"；
 * - 把页面地址当 API 地址填（如 `http://host/apps`）→ 拿回的是 HTML；
 * - 401/403 的令牌过期/无权限。
 *
 * @param {Response} response - fetch 结果。
 * @param {string} what - 出错时描述这次请求在干什么。
 * @returns {Promise<any>} 解析后的 JSON（读不出 JSON 时返回 null）。
 */
async function readJson(response, what) {
  if (!response.ok) {
    const snippet = await snippetOf(response)
    const details = { status: response.status, snippet }
    if (/csrf/i.test(snippet)) {
      throw new DifyError(
        'csrf',
        `${what}失败：中台要求 CSRF 校验。鉴权方式选「Dify 控制台 Cookie」，并把整串粘全——`
        + '里面的 csrf_token 会被回填到 X-CSRF-Token 头。当前返回：'
        + `${snippet === '' ? '(空)' : snippet}`,
        details,
      )
    }
    if (snippet.startsWith('<')) {
      throw new DifyError(
        'bad_base_url',
        `${what}失败：这个地址返回的是网页不是接口。中台地址只填到端口（如 http://localhost），`
        + '不要带 /apps 这类页面路径。',
        details,
      )
    }
    if (response.status === 401 || response.status === 403) {
      throw new DifyError(
        'http_status',
        `${what}失败：HTTP ${response.status}（令牌无效或已过期）— ${snippet === '' ? '(空)' : snippet}`,
        details,
      )
    }
    throw new DifyError('http_status', `${what}失败：HTTP ${response.status}${snippet === '' ? '' : ` — ${snippet}`}`, details)
  }
  const raw = await response.text()
  if (raw.trim() === '') return null
  try {
    return JSON.parse(raw)
  } catch {
    const flat = raw.replace(/\s+/g, ' ').trim()
    if (flat.startsWith('<')) {
      throw new DifyError(
        'bad_base_url',
        `${what}返回的是网页不是 JSON：中台地址只填到端口（如 http://localhost），不要带 /apps 这类页面路径。`,
      )
    }
    throw new DifyError('bad_json', `${what}返回的不是 JSON — ${raw.slice(0, ERROR_SNIPPET_LIMIT)}`)
  }
}

/**
 * 从任意返回形状里挖出「列表」：常见 key 依次尝试，再退一步在值里找第一个数组。
 * @param {unknown} payload - 解析后的 JSON。
 * @returns {unknown[]} 候选数组；找不到返回空数组。
 */
export function extractRows(payload) {
  if (Array.isArray(payload)) return payload
  if (typeof payload !== 'object' || payload === null) return []
  const record = /** @type {Record<string, unknown>} */ (payload)
  for (const key of ['data', 'items', 'apps', 'results', 'records', 'list']) {
    const value = record[key]
    if (Array.isArray(value)) return value
    // Dify 控制台把列表再包一层：{ data: { data: [...] } }
    if (typeof value === 'object' && value !== null) {
      for (const inner of ['data', 'items', 'apps', 'results', 'records', 'list']) {
        const nested = /** @type {Record<string, unknown>} */ (value)[inner]
        if (Array.isArray(nested)) return nested
      }
    }
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) return value
  }
  return []
}

/**
 * 把一条原始记录收敛成候选行；字段名按 Dify 与常见中台的几种写法依次兜。
 * @param {unknown} raw - 列表里的一项。
 * @returns {object|null} 候选行；没有可识别 id/name 的返回 null。
 */
export function mapCandidate(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  const row = /** @type {Record<string, unknown>} */ (raw)
  const pick = (keys) => {
    for (const key of keys) {
      const value = row[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
      if (typeof value === 'number') return String(value)
    }
    return ''
  }
  const appId = pick(['id', 'app_id', 'appId', 'uuid', 'app_uuid'])
  const name = pick(['name', 'title', 'app_name', 'appName', 'label'])
  if (appId === '' && name === '') return null
  return {
    appId,
    name: name === '' ? appId : name,
    description: pick(['description', 'desc', 'introduction', 'summary']),
    mode: pick(['mode', 'type', 'app_mode', 'appMode']),
    // 中台若直接给出对话地址与密钥，就用它；否则界面上按 `${base}/v1/chat-messages` 预填。
    requestUrl: pick(['request_url', 'requestUrl', 'chat_url', 'chatUrl', 'endpoint', 'url']),
    apiKey: pick(['api_key', 'apiKey', 'app_key', 'appKey', 'token', 'secret']),
  }
}

/**
 * 给列表路径补分页参数。
 *
 * Dify 控制台的 `/console/api/apps` 是分页接口，默认只回 20 条；不补参数就会
 * 「同步」出一半。只在这个已知端点、且用户没自己写 query 时才补，别的路径不猜。
 *
 * @param {string} path - 用户填的列表路径。
 * @returns {string} 补好分页的路径。
 */
export function withPaging(path) {
  const value = typeof path === 'string' ? path.trim() : ''
  if (value === '' || value.includes('?')) return value
  if (!value.includes('/console/api/apps')) return value
  return `${value}?page=1&limit=${LIST_PAGE_LIMIT}`
}

/**
 * 拉取中台「全部可用智能体」。
 *
 * 应用一多，一页就装不下：Dify 控制台的 `/console/api/apps` 会回 `has_more`，
 * 这里按它的 page 自己往下翻，直到 `has_more` 为 false。返回形状里没有 `has_more`
 * 的中台只请求一页——不猜别人的分页协议，也不对不懂分页的接口反复打。
 *
 * @param {object} state - 含 baseUrl / listPath / authMode / token / timeoutMs。
 * @param {object} [options] - 调用选项。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<object[]>} 候选行数组。
 * @throws {DifyError} 地址为空 / 网络失败 / 鉴权失败 / 返回体读不懂。
 */
export async function fetchAgentList(state, options = {}) {
  if (state.baseUrl === '') {
    throw new DifyError('no_base_url', '还没填中台地址：先在设置页填「中台地址」并保存。')
  }
  const basePath = withPaging(state.listPath || DEFAULT_LIST_PATH)
  const headers = authHeaders(state)
  /** @type {object[]} */
  const collected = []
  let lastPayload = null
  let page = 1
  while (page <= MAX_LIST_PAGES) {
    const path = page === 1 ? basePath : withPageNumber(basePath, page)
    const url = joinUrl(state.baseUrl, path)
    let response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        signal: combineSignal(options.signal, state.timeoutMs),
      })
    } catch (error) {
      // 第一页就连不上要如实报错；后续页断了就用已拿到的部分（总比整批失败好）。
      if (page === 1) {
        throw new DifyError('network', `连不上中台 ${url} — ${describeFetchError(error)}`, { url })
      }
      break
    }
    const payload = await readJson(response, page === 1 ? '拉取智能体列表' : `拉取智能体列表（第 ${page} 页）`)
    lastPayload = payload
    const rows = extractRows(payload)
    collected.push(...rows)
    const hasMore = payload !== null && typeof payload === 'object' && payload.has_more === true
    if (!hasMore || rows.length === 0) break
    page += 1
  }
  const candidates = collected.map(mapCandidate).filter((one) => one !== null)
  if (candidates.length === 0) {
    const url = joinUrl(state.baseUrl, basePath)
    throw new DifyError(
      'empty_list',
      `中台返回里没找到智能体列表（${url}）：接口路径或返回形状可能不对，返回体片段 ${JSON.stringify(lastPayload)?.slice(0, 200) ?? '(空)'}`,
      { url },
    )
  }
  return candidates
}

/**
 * 把分页参数里的 page 换成指定页（已带 `page=` 就替换，否则追加）。
 * @param {string} path - 列表路径。
 * @param {number} page - 目标页码。
 * @returns {string} 新路径。
 */
export function withPageNumber(path, page) {
  const value = typeof path === 'string' ? path : ''
  if (!/[?&]page=\d+/.test(value)) {
    return value.includes('?') ? `${value}&page=${page}` : `${value}?page=${page}`
  }
  return value.replace(/([?&])page=\d+/, `$1page=${page}`)
}

/** 把 fetch 的异常翻成一句能让人动手的话。 */
export function describeFetchError(error) {
  const cause = error && typeof error === 'object' ? error.cause : undefined
  // undici 在「多地址尝试都失败」时会把原因包成 AggregateError，真实 errno 在 errors[0] 里。
  const nested = cause && typeof cause === 'object' && Array.isArray(cause.errors) ? cause.errors[0] : undefined
  const codeOf = (one) => (one && typeof one === 'object' && typeof one.code === 'string' ? one.code : '')
  const code = codeOf(cause) || codeOf(nested)
  const messageOf = (one) => (one && typeof one === 'object' && typeof one.message === 'string' ? one.message : '')
  if (error && typeof error === 'object' && error.name === 'TimeoutError') return '请求超时'
  if (code === 'ECONNREFUSED') return '端口没人监听（ECONNREFUSED）'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析不了（ENOTFOUND）'
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return '连接超时（ETIMEDOUT）'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '主机不可达（EHOSTUNREACH）'
  if (code === 'CERT_HAS_EXPIRED' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT') return `证书校验失败（${code}）`
  const message = messageOf(error) || String(error)
  // 兜底时把 undici 里更有信息量的那句也带上：'fetch failed' 本身没说明任何事。
  const detail = messageOf(nested) || messageOf(cause)
  if (message === 'fetch failed' && detail !== '') return `fetch failed：${detail}`
  return code === '' ? message : `${message}（${code}）`
}

/**
 * 从对话返回里取出答案与对话 id：Dify 原生、包一层 data、以及 OpenAI 兼容三种都认。
 * @param {unknown} payload - 解析后的 JSON。
 * @returns {{answer: string, conversationId: string, messageId: string}} 收敛后的结果。
 */
export function extractAnswer(payload) {
  if (typeof payload !== 'object' || payload === null) {
    return { answer: '', conversationId: '', messageId: '' }
  }
  const record = /** @type {Record<string, any>} */ (payload)
  const scopes = [record, record.data, record.result].filter(
    (one) => typeof one === 'object' && one !== null,
  )
  const pickString = (keys) => {
    for (const scope of scopes) {
      for (const key of keys) {
        const value = scope[key]
        if (typeof value === 'string' && value.trim() !== '') return value
      }
    }
    return ''
  }
  let answer = pickString(['answer', 'output', 'text', 'content', 'response'])
  if (answer === '') {
    // workflow 应用：结果在 data.outputs 里，是一组「变量名 → 值」，没有单一 answer。
    const outputs = record.data && typeof record.data === 'object' ? record.data.outputs : undefined
    if (outputs && typeof outputs === 'object' && !Array.isArray(outputs)) {
      answer = Object.entries(outputs)
        .map(([key, value]) => {
          if (typeof value === 'string') return `${key}: ${value}`
          return `${key}: ${JSON.stringify(value)}`
        })
        .join('\n')
        .trim()
    }
  }
  if (answer === '') {
    // OpenAI 兼容：choices[0].message.content
    for (const scope of scopes) {
      const choices = scope.choices
      if (Array.isArray(choices) && choices.length > 0) {
        const message = choices[0] && choices[0].message
        const content = message && typeof message.content === 'string' ? message.content : ''
        if (content.trim() !== '') {
          answer = content
          break
        }
      }
    }
  }
  return {
    answer,
    // workflow 用 workflow_run_id 标识这一次执行，续接没有意义但日志里有用。
    conversationId: pickString(['conversation_id', 'conversationId', 'workflow_run_id']),
    messageId: pickString(['message_id', 'messageId', 'id']),
  }
}

/**
 * 按应用类型挑默认服务端点。`workflow` 应用没有 query，走 `/v1/workflows/run`；
 * 文本补全走 `/v1/completion-messages`；chat / advanced-chat 走 `/v1/chat-messages`。
 * @param {string} mode - Dify 的 app mode。
 * @returns {string} 默认路径。
 */
export function defaultPathForMode(mode) {
  const value = typeof mode === 'string' ? mode.trim().toLowerCase() : ''
  if (value === 'workflow') return DEFAULT_WORKFLOW_PATH
  if (value === 'completion') return DEFAULT_COMPLETION_PATH
  return DEFAULT_CHAT_PATH
}

/**
 * 这次对话该打哪个地址：用户自己填过（不是那个默认 chat 路径）就尊重它，
 * 否则按 app mode 自动选——workflow 应用打到 chat-messages 一定失败。
 * @param {object} agent - 智能体记录（requestUrl / mode）。
 * @param {object} state - 全局状态（baseUrl）。
 * @returns {string} 完整请求地址。
 */
export function chatUrlFor(agent, state) {
  const explicit = typeof agent.requestUrl === 'string' ? agent.requestUrl.trim() : ''
  const isDefaultish = explicit === '' || explicit === DEFAULT_CHAT_PATH
  if (isDefaultish) return joinUrl(state.baseUrl, defaultPathForMode(agent.mode))
  return joinUrl(state.baseUrl, explicit)
}

/**
 * 把 SSE 数据流收敛成 {answer, conversationId, messageId}。
 *
 * Dify 的流式事件（每行 `data: {...}`）：
 * - chat / advanced-chat：`message` 事件带 `answer` 增量，`message_end` 带
 *   conversation_id / message_id；`message_replace` 是内容审核后的整体替换。
 * - workflow：`workflow_finished` 带 `data.outputs`（与 blocking 返回同形状）。
 * - `ping` 心跳忽略；`error` 事件要如实抛出。
 *
 * @param {Response} response - fetch 的响应（body 是 SSE）。
 * @param {object} options - 选项。
 * @param {number} options.idleMs - 多久没收到新数据算超时。
 * @param {AbortSignal} [options.signal] - 调用方的取消信号。
 * @param {string} options.what - 出错时描述这次请求在干什么。
 * @returns {Promise<{answer: string, conversationId: string, messageId: string}>} 收敛后的结果。
 */
export async function readSseAnswer(response, options) {
  const idleMs = options.idleMs
  const body = response.body
  if (!body || typeof body.getReader !== 'function') {
    throw new DifyError('no_stream', `${options.what}失败：服务端回了流式响应但没有可读的 body。`)
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let answer = ''
  let conversationId = ''
  let messageId = ''
  let workflowPayload = null
  try {
    for (;;) {
      const chunk = await readChunk(reader, idleMs, options)
      if (chunk === null) break
      buffer += decoder.decode(chunk, { stream: true })
      // SSE 以空行分隔事件；这里按行处理已经够（Dify 每个事件就一行 data）。
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const rawLine = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!rawLine.startsWith('data:')) continue
        const data = rawLine.slice(5).trim()
        if (data === '' || data === '[DONE]') continue
        let event
        try {
          event = JSON.parse(data)
        } catch {
          continue
        }
        if (typeof event !== 'object' || event === null) continue
        const kind = typeof event.event === 'string' ? event.event : ''
        if (kind === 'ping') continue
        if (kind === 'error') {
          const message = typeof event.message === 'string' ? event.message : JSON.stringify(event)
          throw new DifyError('workflow_error', `${options.what}失败：智能体报错 — ${message}`, { event })
        }
        // chat 类：逐块累加
        if (typeof event.answer === 'string' && event.answer !== '') {
          if (kind === 'message_replace') answer = event.answer
          else answer += event.answer
        }
        if (typeof event.conversation_id === 'string' && event.conversation_id !== '') {
          conversationId = event.conversation_id
        }
        if (typeof event.message_id === 'string' && event.message_id !== '') {
          messageId = event.message_id
        }
        // workflow 类：完成事件里才有 outputs
        if (kind === 'workflow_finished' && event.data && typeof event.data === 'object') {
          workflowPayload = event.data
          if (typeof event.data.id === 'string') workflowPayload = { ...event.data, workflow_run_id: event.workflow_run_id || event.data.id }
        }
        if (typeof event.workflow_run_id === 'string' && event.workflow_run_id !== '' && conversationId === '') {
          conversationId = event.workflow_run_id
        }
      }
    }
  } finally {
    // 提前退出（比如答案够了 / 抛错）时别把连接挂着。
    try {
      await reader.cancel()
    } catch {
      // 已经结束或已断开，取消失败无所谓
    }
  }
  if (answer.trim() === '' && workflowPayload !== null) {
    // workflow 的答案藏在 data.outputs 里，复用 blocking 的摊平逻辑。
    const flat = extractAnswer({ data: workflowPayload })
    return {
      answer: flat.answer,
      conversationId: conversationId || flat.conversationId,
      messageId: messageId || flat.messageId,
    }
  }
  return { answer, conversationId, messageId }
}

/**
 * 读一块数据，带「空闲超时」：idleMs 内没新数据就当失败。
 * 用 setTimeout 而非 AbortSignal.timeout —— 后者无法随数据到达而重置。
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader - 流读取器。
 * @param {number} idleMs - 空闲上限（毫秒）。
 * @param {object} options - 传入 what 以便报错。
 * @returns {Promise<Uint8Array|null>} 数据块；流结束返回 null。
 */
function readChunk(reader, idleMs, options) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new DifyError('timeout', `${options.what}超时：${Math.round(idleMs / 1000)} 秒内没收到智能体的任何新数据。`))
    }, idleMs)
  })
  return Promise.race([reader.read(), timeout])
    .then((result) => (result.done ? null : result.value))
    .finally(() => clearTimeout(timer))
}

/**
 * 给一条智能体发一次请求，拿回答案。
 *
 * 两种应用形状分得很清楚：
 * - chat / advanced-chat：`POST /v1/chat-messages`，body 带 `query`，返回 `answer`；
 * - workflow：`POST /v1/workflows/run`，body 带 `inputs`（起点变量的键值），返回 `data.outputs`。
 *
 * @param {object} agent - 已添加的智能体记录（含 requestUrl / apiKey / user / mode）。
 * @param {object} state - 全局状态（超时、鉴权兜底）。
 * @param {object} input - 本次输入。
 * @param {string} [input.query] - chat 类应用要问的话。
 * @param {object} [input.inputs] - workflow 类应用的起点变量。
 * @param {string} [input.conversationId] - 续接的对话 id；空串表示新开一轮。
 * @param {AbortSignal} [input.signal] - 取消信号。
 * @returns {Promise<{answer: string, conversationId: string, messageId: string}>} 收敛后的结果。
 */
export async function chatWithAgent(agent, state, input) {
  const requestUrl = chatUrlFor(agent, state)
  if (!/^https?:\/\//i.test(requestUrl)) {
    throw new DifyError('bad_request_url', `智能体「${agent.name}」的请求地址不合法：${requestUrl}`)
  }
  const mode = typeof agent.mode === 'string' ? agent.mode.trim().toLowerCase() : ''
  const isWorkflow = mode === 'workflow'
  const isCompletion = mode === 'completion'
  // 响应模式：streaming 边生成边推（默认），blocking 等服务端生成完再一次性返回。
  // blocking 在慢模型下会被「整请求超时」直接掐断，内网 Dify 因此要求流式。
  // 但也不是一刀切：该智能体自己设了就听它的，没设才用全局默认。
  const effectiveMode = typeof agent.responseMode === 'string' && agent.responseMode !== ''
    ? agent.responseMode
    : (state.responseMode || 'streaming')
  const streaming = effectiveMode !== 'blocking'
  const body = {
    inputs: input.inputs && typeof input.inputs === 'object' ? input.inputs : {},
    response_mode: streaming ? 'streaming' : 'blocking',
    user: agent.user || 'ssp-user',
  }
  if (!isWorkflow) {
    // chat / advanced-chat / completion 都要 query；只有 workflow 不需要。
    body.query = input.query
  }
  if (isWorkflow || isCompletion) {
    // 这两类没有多轮对话的概念，conversation_id 只会把服务端搞糊涂。
    delete body.conversation_id
  } else if (typeof input.conversationId === 'string' && input.conversationId !== '') {
    body.conversation_id = input.conversationId
  }
  const headers = chatHeaders(state, agent.apiKey)
  const appKey = normalizeApiKey(agent.apiKey)
  const timeoutMs = Number.isFinite(state.timeoutMs) ? state.timeoutMs : 15000
  let response
  if (streaming) {
    // 流式：这个 signal 只用来「等响应头」，等到了就撤掉计时器，
    // 否则总超时会把还在推进的流直接掐死（这正是 blocking 的病）。
    const headerController = new AbortController()
    const headerTimer = setTimeout(() => headerController.abort(), timeoutMs)
    const guard = input.signal
      ? AbortSignal.any([input.signal, headerController.signal])
      : headerController.signal
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: guard,
      })
    } catch (error) {
      if (input.signal && input.signal.aborted) throw error
      throw new DifyError('network', `请求智能体「${agent.name}」失败：${describeFetchError(error)}`, { requestUrl })
    } finally {
      clearTimeout(headerTimer)
    }
  } else {
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combineSignal(input.signal, timeoutMs),
      })
    } catch (error) {
      throw new DifyError('network', `请求智能体「${agent.name}」失败：${describeFetchError(error)}`, { requestUrl })
    }
  }
  let payload
  let streamed = null
  try {
    if (streaming && response.ok) {
      streamed = await readSseAnswer(response, {
        idleMs: timeoutMs,
        signal: input.signal,
        what: `调用智能体「${agent.name}」`,
      })
    } else {
      payload = await readJson(response, `调用智能体「${agent.name}」`)
    }
  } catch (error) {
    // 401/403 最容易被误会成「令牌过期」，其实两种身份都可能是元凶：
    // 同步走的是控制台 Cookie，对话走的是应用密钥。这里把「这次用的是哪套身份」
    // 写进消息里，否则用户只能对着一个 401 猜。
    if (error instanceof DifyError && (error.code === 'http_status' || error.code === 'csrf')
      && (response.status === 401 || response.status === 403)) {
      const identity = appKey !== ''
        ? `这次用的是该智能体的应用密钥（${appKey.slice(0, 6)}…，共 ${appKey.length} 字符）`
        : '这次**没有**该智能体的应用密钥，退回了全局鉴权（控制台 Cookie）'
      const advice = appKey !== ''
        ? '请回 Dify 该应用的「访问 API」页重新复制密钥 —— 注意是 app- 开头的那串，不要复制成控制台令牌；也确认它属于这个中台实例。'
        : 'Dify 服务 API（/v1/…）不认控制台 Cookie，必须给这条智能体填应用密钥：Dify → 该应用 → 访问 API → 复制 app-… 填到列表的「密钥」列。'
      throw new DifyError(error.code, `${error.message}\n· ${identity}\n· ${advice}`, {
        ...error.details,
        requestUrl,
        identity: appKey === '' ? 'cookie-fallback' : 'app-key',
        status: response.status,
      })
    }
    throw error
  }
  const parsed = streamed !== null ? streamed : extractAnswer(payload)
  if (parsed.answer.trim() === '') {
    const shape = streamed !== null ? '(流式响应里没有 answer / outputs)' : (JSON.stringify(payload)?.slice(0, 200) ?? '(空)')
    throw new DifyError(
      'no_answer',
      `智能体「${agent.name}」返回里没有答案字段 — ${shape}`,
      { requestUrl },
    )
  }
  return parsed
}
