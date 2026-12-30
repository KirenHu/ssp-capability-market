'use strict'

/**
 * kczx-dify-management — 状态存储。
 *
 * 落盘位置：`<dataDir>/dify-apps/state.json`
 * （SSP_DATA_DIR 未设置或为空时退回 `<dataDir>`，与宿主 resolveDataDir 的语义一致）。
 *
 * 为什么不用宿主 config：中台地址、令牌、每条智能体的密钥都是运行时由设置页
 * 现填现存的，改一次不该重启宿主，也不该塞进 profile 的 runtime-config。
 * 所以这里是一份自己的小 JSON：原子写（tmp + rename）、尽量 0600（令牌是明文）。
 *
 * 为什么零依赖：不引第三方包，只用 node: 内置；ESM 直接跑，无需编译。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 状态文件结构版本；将来改结构时用来迁移。 */
export const STATE_VERSION = 1

/** 鉴权方式：Bearer 令牌 / Dify 应用密钥头 / Dify 控制台 Cookie / 不带鉴权。 */
export const AUTH_MODES = ['bearer', 'x-app-key', 'cookie', 'none']

/**
 * 对话的响应模式。
 *
 * `streaming`：服务端边生成边推 SSE，我们逐块收。模型慢也不会撞上总超时
 * ——超时改成「多久没收到新数据」，而不是「整个请求必须多少秒内结束」。
 * `blocking`：等服务端生成完再一次性返回。只适合快接口；内网 Dify 明确要求流式。
 *
 * 全局那个是**默认值**；每条智能体可各自覆盖（大模型问答走流式、快接口走阻塞）。
 */
export const RESPONSE_MODES = ['streaming', 'blocking']

/** 中台请求默认超时（毫秒）。拉列表用总超时；对话在 streaming 下用它当「空闲超时」。 */
export const DEFAULT_TIMEOUT_MS = 15000

/** 存储层错误：带一个稳定 code，供接口层映射 HTTP 状态。 */
export class DifyStoreError extends Error {
  /**
   * @param {string} code - 稳定错误码（store_corrupt / store_unreadable / store_write_failed）。
   * @param {string} message - 中文可读消息。
   */
  constructor(code, message) {
    super(message)
    this.name = 'DifyStoreError'
    this.code = code
  }
}

/**
 * 解析宿主 home 目录：显式 `SSP_DATA_DIR` 优先，空白视作未设置，最后退回 `<dataDir>`。
 * @param {NodeJS.ProcessEnv} [env] - 环境变量来源，测试可注入。
 * @returns {string} 绝对路径。
 */
export function dataHome(env = process.env) {
  const raw = typeof env.SSP_DATA_DIR === 'string' ? env.SSP_DATA_DIR.trim() : ''
  if (!raw) throw new DifyStoreError('sandbox_required', 'SSP_DATA_DIR (--data) is required.')
  return raw
}

/**
 * 状态文件绝对路径。
 * @param {string} home - 宿主 home 目录。
 * @returns {string} `<dataDir>/dify-apps/state.json`。
 */
export function stateFilePath(home) {
  return join(home, 'dify-apps', 'state.json')
}

/** 一份空白状态（首次安装、文件丢失、或内容不可修复时使用）。 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    baseUrl: '',
    listPath: '/console/api/apps',
    // 默认走控制台 Cookie：Dify 的应用列表只在控制台 API 上，而它认 Cookie，
    // 裸 Bearer 拿不到（实测 401）。
    authMode: 'cookie',
    token: '',
    // 默认流式：blocking 要等服务端把答案生成完才回，模型一慢就整请求超时。
    responseMode: 'streaming',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    agents: [],
  }
}

/** 把任意输入收成剪裁后的字符串；非字符串一律空串。 */
export function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 收敛一条智能体记录：字段一律补齐、类型一律修正，坏记录返回 null（丢弃）。
 * @param {unknown} raw - 状态文件里的原始记录。
 * @returns {object|null} 规范化后的记录。
 */
export function normalizeAgent(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  const record = /** @type {Record<string, unknown>} */ (raw)
  const toolName = text(record.toolName)
  const name = text(record.name)
  if (toolName === '' || name === '') return null
  return {
    toolName,
    name,
    appId: text(record.appId),
    description: text(record.description),
    mode: text(record.mode),
    requestUrl: text(record.requestUrl),
    apiKey: text(record.apiKey),
    // 空串 = 跟随全局默认；否则该智能体用自己的。
    responseMode: RESPONSE_MODES.includes(text(record.responseMode)) ? text(record.responseMode) : '',
    user: text(record.user) || 'ssp-user',
    addedAt: text(record.addedAt),
  }
}

/**
 * 收敛整份状态：未知键丢弃，缺失键补默认，坏记录过滤掉（不让一条烂数据毒死全部）。
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {object} 规范化后的状态。
 */
export function normalizeState(raw) {
  const base = emptyState()
  if (typeof raw !== 'object' || raw === null) return base
  const record = /** @type {Record<string, unknown>} */ (raw)
  const timeout = Number(record.timeoutMs)
  const authMode = text(record.authMode)
  const responseMode = text(record.responseMode)
  const agents = Array.isArray(record.agents) ? record.agents : []
  return {
    version: STATE_VERSION,
    baseUrl: text(record.baseUrl),
    listPath: text(record.listPath) || base.listPath,
    authMode: AUTH_MODES.includes(authMode) ? authMode : base.authMode,
    token: text(record.token),
    responseMode: RESPONSE_MODES.includes(responseMode) ? responseMode : base.responseMode,
    timeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, 300000) : base.timeoutMs,
    agents: agents.map(normalizeAgent).filter((one) => one !== null),
  }
}

/**
 * 构造一个store：首次读时从磁盘装载，之后以内存为准；每次写入原子落盘。
 * @param {{ file: string }} options - 状态文件绝对路径。
 * @returns {object} store。
 */
export function createStore(options) {
  const file = options.file
  /** @type {object|null} */
  let cache = null

  /** 从磁盘装载（文件不存在 = 空白状态，不算错误）。 */
  const load = () => {
    if (!existsSync(file)) return emptyState()
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      throw new DifyStoreError('store_unreadable', `读不到状态文件 ${file}：${error.message}`)
    }
    if (raw.trim() === '') return emptyState()
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new DifyStoreError('store_corrupt', `状态文件不是合法 JSON（${file}）：${error.message}`)
    }
    return normalizeState(parsed)
  }

  /** 原子写：先写 tmp 再 rename；尽量收紧权限（Windows 上是尽力而为）。 */
  const persist = (state) => {
    const tmp = `${file}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      try {
        chmodSync(file, 0o600)
      } catch {
        // Windows 上 chmod 基本无效，失败不是问题。
      }
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 清理失败就算了，别把真实错误盖住。
      }
      throw new DifyStoreError('store_write_failed', `写不了状态文件 ${file}：${error.message}`)
    }
  }

  /** 当前状态（首次调用触发装载）。 */
  const data = () => {
    if (cache === null) cache = load()
    return cache
  }

  return {
    /** 状态文件绝对路径（界面上直接展示给用户）。 */
    file,
    /** 当前状态对象（只读使用；改请走 update）。 */
    data,
    /**
     * 事务式更新：mutator 返回新状态（或就地改后返回同一个），随后原子落盘。
     * @param {(state: object) => object} mutator - 变更函数。
     * @returns {object} 落盘后的状态。
     */
    update(mutator) {
      const current = data()
      const next = normalizeState(mutator(current))
      persist(next)
      cache = next
      return next
    },
    /** 磁盘上的原始状态，忽略内存缓存（用于排查外部改动）。 */
    reload() {
      cache = load()
      return cache
    },
  }
}
