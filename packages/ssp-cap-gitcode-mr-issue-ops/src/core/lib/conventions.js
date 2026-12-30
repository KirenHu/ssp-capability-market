/**
 * GitCode MR 工具约定:API base、host 匹配、默认仓库、参数校验、掩码。
 *
 * 通用性设计:固定值全部可被环境变量覆盖——
 *   GITCODE_API_BASE          API base(默认 https://api.gitcode.com/api/v5)
 *   GITCODE_MR_REPO_DIR       token 探测的显式 git 仓目录(设置后为唯一探测目录,
 *                             不再扫描会话目录与默认仓;用于确定性隔离)
 *   GITCODE_MR_EXPECTED_LOGIN 校验 token 时钉住的期望 login(缺省不钉)
 *
 * @module gitcode-mr-tools/conventions
 */

/** API base 默认值(2026-11-23 实测:api.gitcode.com 与 gitcode.com 等价)。 */
export const API_BASE_DEFAULT = 'https://api.gitcode.com/api/v5'

/** git remote URL 中视为 GitCode 的 host(凭据才可能装着 PAT)。 */
export const GITCODE_HOSTS = new Set(['gitcode.com', 'api.gitcode.com'])

/** token 探测兜底仓(需求书 §8 的本机环境;其它环境用 GITCODE_MR_REPO_DIR 指定)。 */
export const DEFAULT_REPO_DIR = '~/projects/landingzone-workbench'

/** 列表分页默认与客户端上限(服务端上限未钉死,见 README 探测记录)。 */
export const PER_PAGE_DEFAULT = 20
export const PER_PAGE_MAX = 100

/** owner/repo 合法形状(防路径注入)。 */
export const NAME_SHAPE = /^[A-Za-z0-9_.-]{1,100}$/

/** username-only 凭据段视作 PAT 的形状下限(password 分支不受此限,/user 校验兜底)。 */
export const PAT_SHAPE = /^[A-Za-z0-9_-]{16,}$/

/** 图片上传客户端护栏(官方文档 20MB/张;paths/images 软上限防 agent 失控)。 */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const IMAGE_PATHS_MAX = 10

/** 参数校验失败(mr/upload/comment 共用;工具层按 name 分派为 PARAM)。 */
export class GitcodeParamError extends Error {
  constructor(message) {
    super(message)
    this.name = 'GitcodeParamError'
    this.code = 'PARAM'
  }
}

/** owner/repo 形状校验(NAME_SHAPE,防路径注入)。 */
export function requireName(v, label) {
  if (typeof v !== 'string' || !NAME_SHAPE.test(v)) {
    throw new GitcodeParamError(`${label} 必须是非空字符串(限 [A-Za-z0-9_.-]):${JSON.stringify(v)}`)
  }
}

/** 整数区间校验(缺省取 fallback)。 */
export function intIn(v, label, min, max, fallback) {
  if (v === undefined || v === null) return fallback
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new GitcodeParamError(`${label} 必须是整数,收到:${JSON.stringify(v)}`)
  }
  if (v < min || v > max) throw new GitcodeParamError(`${label} 须在 ${min}-${max} 之间,收到:${v}`)
  return v
}

/** 布尔校验(缺省取 fallback;非布尔 → PARAM)。 */
export function boolIn(v, label, fallback = false) {
  if (v === undefined || v === null) return fallback
  if (typeof v !== 'boolean') {
    throw new GitcodeParamError(`${label} 须为布尔值,收到:${JSON.stringify(v)}`)
  }
  return v
}

/** 非空白字符串校验。 */
export function requireText(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new GitcodeParamError(`${label} 必填且不能为空白字符串。`)
  }
}

/** 展开路径里的 ~。 */
export function expandHome(p) {
  if (p === '~') return process.env.HOME ?? ''
  if (p.startsWith('~/') || p.startsWith('~\\')) return (process.env.HOME ?? '') + p.slice(1)
  return p
}

/**
 * 掩码字符串里的 URL 凭据段:`https://oauth2:TOKEN@gitcode.com/...` → `https://***@gitcode.com/...`。
 * 递归作用于对象/数组的每个字符串值;任何输出前过一遍(token 红线)。
 */
export function maskCredentials(value) {
  if (typeof value === 'string') {
    return value.replace(/(https?:\/\/)([^@/\s"'#]+)@/g, '$1***@')
  }
  if (Array.isArray(value)) return value.map(maskCredentials)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = maskCredentials(v)
    return out
  }
  return value
}

/** 把 value 中出现的 token 字面量替换为 [REDACTED](递归)。 */
export function redactToken(value, token) {
  if (token === undefined || token === null || token === '') return value
  if (typeof value === 'string') {
    return value.includes(token) ? value.split(token).join('[REDACTED]') : value
  }
  if (Array.isArray(value)) return value.map(v => redactToken(v, token))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactToken(v, token)
    return out
  }
  return value
}
