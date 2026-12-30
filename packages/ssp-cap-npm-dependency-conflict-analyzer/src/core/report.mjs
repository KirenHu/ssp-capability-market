/**
 * 动作分发：一次调用 = 一次只读扫描 + 一个动作的判定。
 *
 * 四个动作共用同一份扫描结果（scanProject → buildEdges → resolvePeers），
 * 各自只做判断、不产生副作用；`fix-plan` 也只拼命令字符串。
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'

import { analyze, actionConflicts, actionDupes, actionFixPlan, actionWhy } from './actions.mjs'
import { DEFAULT_LIMITS } from './scan.mjs'
import { PkgInputError } from './errors.mjs'

/** 包版本（一处定义，工具 / CLI / 报告共用）。 */
export const VERSION = '0.1.0'

/** 支持的动作。 */
export const ACTIONS = ['why', 'dupes', 'conflicts', 'fix-plan']

/** 固定能力边界：每次结果都带，避免调用方以为它能改盘。 */
export const LIMITATIONS = [
  '只读：只调用 node:fs 的读 API（readdir/lstat/stat/realpath/readFile）。不写文件、不跑 install、不删东西、不联网。',
  'fix-plan 只输出命令与 package.json 片段，不执行；照着跑之前请先看它标的风险等级。',
  'lock 一致性只覆盖 package-lock.json / npm-shrinkwrap.json；pnpm-lock.yaml / yarn.lock 只标记「未解析」，不猜。',
  'peer 判定只认 semver 子集（^ ~ >= <= 精确/部分版本/|| /连字符区间）；file: / npm: 别名 / git / dist-tag 一律标「未判定」，不报成冲突。',
  'pnpm 的 .pnpm 内容寻址目录不扫：按逻辑符号链接走，用 realpath 判断「是不是同一个实例」，所以同一实例的多条链接不算重复副本。',
  '扫描有上限（默认最多 2 万个包副本、24 层、每个包体积统计 2 万个条目），超限会标 truncated 而不是假装扫完。',
]

/**
 * 执行一个动作（只读）。
 * @param {'why'|'dupes'|'conflicts'|'fix-plan'} action 动作
 * @param {object} [options] 选项
 * @param {string} [options.root] 项目目录（默认当前工作目录）
 * @param {string} [options.package] why 需要的包名
 * @param {number} [options.maxPackages] 包数上限
 * @param {number} [options.maxDepth] 深度上限
 * @param {number} [options.maxSizeEntries] 体积统计条目上限
 * @param {boolean} [options.sizes] 是否统计体积（默认 true）
 * @param {number} [options.minCopies] dupes 的最少份数（默认 2）
 * @param {AbortSignal} [options.signal] 取消信号（只在扫描前后检查）
 * @returns {Promise<object>} 结果（纯 JSON）
 */
export async function runAction(action, options = {}) {
  if (!ACTIONS.includes(action)) {
    throw new PkgInputError('invalid_action', `不认识的动作 ${JSON.stringify(action)}`, {
      hint: `可选：${ACTIONS.join(' / ')}`,
    })
  }

  if (!options.root) throw new PkgInputError('missing_root', '必须显式提供项目目录 root');
  const root = String(options.root)
  const rootInfo = await checkRoot(root)

  const limits = {
    maxPackages: positive(options.maxPackages, DEFAULT_LIMITS.maxPackages),
    maxDepth: positive(options.maxDepth, DEFAULT_LIMITS.maxDepth),
    maxSizeEntries: positive(options.maxSizeEntries, DEFAULT_LIMITS.maxSizeEntries),
    sizes: options.sizes !== false,
  }

  const started = Date.now()
  const { scan, edges, peers } = await analyze(rootInfo.abs, limits)
  if (options.signal?.aborted) throw new PkgInputError('aborted', '调用被取消', { hint: '重试即可。' })

  let report
  switch (action) {
    case 'why':
      report = actionWhy(scan, edges, options.package)
      break
    case 'dupes':
      report = actionDupes(scan, edges, { minCopies: options.minCopies })
      break
    case 'conflicts':
      report = actionConflicts(scan, edges, peers)
      break
    case 'fix-plan':
      report = actionFixPlan(scan, edges, peers)
      break
    default:
      throw new PkgInputError('invalid_action', `不认识的动作 ${action}`)
  }

  const notes = [...(report.notes ?? []), ...rootInfo.warnings]

  const base = {
    tool: 'npm_dep_audit',
    version: VERSION,
    action,
    root: rootInfo.abs,
    readOnly: true,
    packageManager: scan.packageManager,
    stats: scan.stats,
    limits: { ...scan.limits, sizes: limits.sizes },
    durationMs: Date.now() - started,
    limitations: [...LIMITATIONS],
  }

  return { ...base, ...report, notes }
}

/**
 * 校验项目根（只读）。
 * @param {string} root 用户给的路径
 * @returns {Promise<{abs:string, warnings:string[]}>} 绝对路径与提醒
 */
async function checkRoot(root) {
  let info
  try {
    info = await stat(root)
  } catch (error) {
    throw new PkgInputError('root_not_found', `目录不存在：${root}`, {
      hint: '给项目根目录（含 package.json / node_modules 的那一层）。',
      cause: error,
    })
  }
  if (!info.isDirectory()) {
    throw new PkgInputError('root_is_file', `这不是目录：${root}`, { hint: 'root 要指向目录。' })
  }
  const abs = resolvePath(root)
  const warnings = []
  if (isBroadRoot(abs)) {
    warnings.push(`root 指向 ${abs}，这是一个很大的目录；建议指向具体项目根，否则扫描会被上限截断。`)
  }
  return { abs, warnings }
}

/**
 * 归一化路径（不解析符号链接：pnpm 的逻辑路径本身就是有价值的）。
 * @param {string} path 路径
 * @returns {string} 绝对路径
 */
function resolvePath(p) {
  if (isAbsolute(p)) return p.replace(/[\\/]+$/, '') || p
  throw new PkgInputError('relative_root', 'root 必须为已校验的绝对路径')
}

/**
 * 把用户值规整成正整数，非法就退回默认值。
 * @param {unknown} value 原值
 * @param {number} fallback 默认值
 * @returns {number} 正整数
 */
function positive(value, fallback) {
  const number = Math.trunc(Number(value))
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * 是否在扫描一个「很大的目录」（仅用于提示，不阻止）。
 * @param {string} abs 绝对路径
 * @returns {boolean} 是否是根目录或用户主目录
 */
export function isBroadRoot(abs) {
  return abs === sep
}
