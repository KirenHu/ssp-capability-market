/**
 * 层数与体积估算：**模型写清，数字标 estimated**。
 *
 * 模型（v1）：
 *   体积 ≈ 基础镜像解包大小（本地快照表，带 sourceDate）
 *        + 最终阶段里 apt/apk/pip/npm 装的包（本地包大小表）
 *        + 最终阶段 COPY/ADD 的本地文件实际字节（stat，不读内容）
 *   每一条 RUN / COPY / ADD 记 1 层；其余指令只改元数据，单独计数、不计层。
 *
 * 估算的三个诚实标记：
 *   - `estimated: true` 永远在；
 *   - `range` 给 ±tolerance（默认 15%），只在这些输入**全部已知**时给；
 *   - 基础镜像查不到 → `unknown_base`，基础大小 null、总体积 null——不猜。
 *   有未知贡献（未知包 / 多阶段 COPY / 远程 ADD）→ 总体积 null + `partialBytes` 只报已知部分。
 */

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { LAYER_INSTRUCTIONS } from './parse.mjs'

/** 基础镜像快照表的日期（本机维护，不是实时 registry 数据）。 */
export const TABLE_SOURCE_DATE = '2026-11-09'

/** 默认预算：500 MB。 */
export const DEFAULT_BUDGET_BYTES = 500 * 1024 * 1024

/** 估算容差（±15%）。 */
export const TOLERANCE_PCT = 15

/**
 * 基础镜像本地快照表。
 * unpackedBytes 是「解包后」量级（docker image inspect 的 Size），单位字节；值取常见公开量级，**不是实测**。
 * eol 是上游停止维护的大致日期，只用来提示「陈旧」，不是精确契约。
 */
export const BASE_IMAGES = Object.freeze({
  'scratch': { unpackedBytes: 0, eol: null },
  'busybox:latest': { unpackedBytes: 4_400_000, eol: null },
  'alpine:3.19': { unpackedBytes: 7_800_000, eol: null },
  'alpine:3.20': { unpackedBytes: 8_100_000, eol: null },
  'debian:12': { unpackedBytes: 124_000_000, eol: null },
  'ubuntu:20.04': { unpackedBytes: 72_800_000, eol: '2025-05-31' },
  'ubuntu:22.04': { unpackedBytes: 77_800_000, eol: null },
  'ubuntu:24.04': { unpackedBytes: 78_100_000, eol: null },
  'node:18': { unpackedBytes: 1_100_000_000, eol: '2025-04-30' },
  'node:18-alpine': { unpackedBytes: 175_000_000, eol: '2025-04-30' },
  'node:20': { unpackedBytes: 1_150_000_000, eol: null },
  'node:20-alpine': { unpackedBytes: 135_000_000, eol: null },
  'node:22': { unpackedBytes: 1_250_000_000, eol: null },
  'node:22-alpine': { unpackedBytes: 145_000_000, eol: null },
  'python:3.11-slim': { unpackedBytes: 125_000_000, eol: null },
  'python:3.12': { unpackedBytes: 1_020_000_000, eol: null },
  'python:3.12-slim': { unpackedBytes: 130_000_000, eol: null },
  'golang:1.22': { unpackedBytes: 820_000_000, eol: null },
  'golang:1.22-alpine': { unpackedBytes: 300_000_000, eol: null },
  'nginx:1.25-alpine': { unpackedBytes: 43_000_000, eol: null },
  'nginx:1.27-alpine': { unpackedBytes: 45_000_000, eol: null },
  'redis:7-alpine': { unpackedBytes: 41_000_000, eol: null },
  'postgres:16': { unpackedBytes: 430_000_000, eol: null },
  'rust:1.77': { unpackedBytes: 1_400_000_000, eol: null },
})

/**
 * 包大小表（安装后增量，字节，量级估计）。
 * 值是「常见公开量级」，不是实测；未知包一律进 unknown，不猜。
 */
export const PACKAGE_TABLE = Object.freeze({
  apt: {
    'build-essential': 250_000_000,
    'gcc': 40_000_000,
    'g++': 45_000_000,
    'make': 5_000_000,
    'git': 45_000_000,
    'curl': 1_000_000,
    'wget': 1_000_000,
    'ca-certificates': 300_000,
    'python3': 60_000_000,
    'python3-pip': 5_000_000,
    'vim': 40_000_000,
    'openssh-client': 5_000_000,
    'libssl-dev': 10_000_000,
    'zlib1g-dev': 1_000_000,
    'postgresql-client': 10_000_000,
  },
  apk: {
    'build-base': 120_000_000,
    'git': 20_000_000,
    'curl': 1_500_000,
    'python3': 60_000_000,
    'libc6-compat': 1_000_000,
  },
  pip: {
    'numpy': 20_000_000,
    'pandas': 60_000_000,
    'requests': 2_000_000,
    'flask': 3_000_000,
    'torch': 800_000_000,
    'tensorflow': 600_000_000,
  },
  npm: {
    'typescript': 25_000_000,
    '@angular/cli': 60_000_000,
    'pm2': 10_000_000,
    'next': 120_000_000,
  },
})

/**
 * 查基础镜像。
 * @param {{base:string,tag:string|null,digest:string|null}} from FROM 拆解
 * @returns {object} 查询结果
 */
export function lookupBase(from) {
  const base = String(from?.base ?? '')
  const tag = from?.tag ?? null
  const key = tag ? `${base}:${tag}` : base
  const candidates = [key, base, `${base}:latest`]
  for (const candidate of candidates) {
    const entry = BASE_IMAGES[candidate]
    if (entry) {
      return {
        status: 'known',
        image: candidate,
        requested: key,
        unpackedBytes: entry.unpackedBytes,
        eolDate: entry.eol,
        source: 'local-snapshot',
        sourceDate: TABLE_SOURCE_DATE,
        pinned: Boolean(from?.digest) || Boolean(tag && tag !== 'latest'),
      }
    }
  }
  return {
    status: 'unknown_base',
    image: key,
    requested: key,
    unpackedBytes: null,
    eolDate: null,
    source: 'local-snapshot',
    sourceDate: TABLE_SOURCE_DATE,
    pinned: Boolean(from?.digest) || Boolean(tag && tag !== 'latest'),
    reason: `本地快照表（${TABLE_SOURCE_DATE}）里没有 ${key}：体积记 null，不猜`,
  }
}

/**
 * 统计层数。
 * @param {object} parsed 解析结果
 * @returns {object} 层数报告
 */
export function estimateLayers(parsed) {
  const perStage = parsed.stages.map((stage) => {
    const layerInstructions = stage.instructions.filter((record) => LAYER_INSTRUCTIONS.includes(record.instruction))
    const others = stage.instructions.filter((record) => !LAYER_INSTRUCTIONS.includes(record.instruction))
    return {
      stage: stage.index,
      alias: stage.alias,
      base: stage.base,
      tag: stage.tag,
      fromLine: stage.fromLine,
      layers: layerInstructions.length,
      layerInstructions: layerInstructions.map((record) => ({ line: record.line, instruction: record.instruction })),
      otherInstructions: others.length,
    }
  })
  return {
    totalLayers: perStage.reduce((sum, stage) => sum + stage.layers, 0),
    finalStageLayers: perStage.at(-1)?.layers ?? 0,
    stages: perStage,
    note: '每条 RUN / COPY / ADD 记 1 层；FROM/ENV/WORKDIR/USER 等只改元数据，单独计数、不计层。',
  }
}

/**
 * 估算体积。
 * @param {{parsed:object,contextDir:string,dockerignorePatterns?:string[],budgetBytes?:number,maxFiles?:number}} input 参数
 * @returns {Promise<object>} 估算报告
 */
export async function estimateSize(input) {
  const parsed = input.parsed
  const contextDir = input.contextDir
  const budgetBytes = Number.isFinite(input.budgetBytes) && input.budgetBytes > 0 ? input.budgetBytes : DEFAULT_BUDGET_BYTES
  const finalStage = parsed.stages.at(-1) ?? null
  if (!finalStage) {
    return {
      status: 'no_dockerfile',
      estimated: true,
      budgetBytes,
      totalBytes: null,
      range: null,
      reason: '没有 FROM，无法估算',
    }
  }

  const base = lookupBase({ base: finalStage.base, tag: finalStage.tag, digest: finalStage.digest })
  const packages = collectPackages(finalStage)
  const copies = await collectCopyBytes(finalStage, contextDir, input.dockerignorePatterns ?? [], input.maxFiles ?? 20000)

  const unknownContributions = []
  for (const item of packages.unknown) unknownContributions.push({ kind: 'package', ...item })
  for (const item of copies.unknown) unknownContributions.push({ kind: 'copy', ...item })
  if (base.status !== 'known') unknownContributions.push({ kind: 'base', image: base.image, reason: base.reason })

  const knownBytes = (base.unpackedBytes ?? 0) + packages.bytes + copies.bytes
  const complete = unknownContributions.length === 0
  const totalBytes = complete ? knownBytes : null
  const range = complete
    ? {
      min: Math.round(totalBytes * (1 - TOLERANCE_PCT / 100)),
      max: Math.round(totalBytes * (1 + TOLERANCE_PCT / 100)),
      tolerancePct: TOLERANCE_PCT,
    }
    : null

  const layers = estimateLayers(parsed)
  const overBudget = totalBytes === null ? null : totalBytes > budgetBytes
  let verdict
  if (base.status !== 'known') verdict = 'unknown_base'
  else if (!complete) verdict = 'unknown_size'
  else verdict = overBudget ? 'over_budget' : 'within_budget'

  return {
    status: base.status === 'known' ? (complete ? 'estimated' : 'partial') : 'unknown_base',
    verdict,
    estimated: true,
    tolerancePct: TOLERANCE_PCT,
    budgetBytes,
    overBudget,
    totalBytes,
    partialBytes: knownBytes,
    range,
    complete,
    base: {
      ...base,
      buildStages: parsed.stages.slice(0, -1).map((stage) => {
        const looked = lookupBase({ base: stage.base, tag: stage.tag, digest: stage.digest })
        return { alias: stage.alias, base: looked.image, status: looked.status, unpackedBytes: looked.unpackedBytes }
      }),
    },
    packages,
    copies,
    unknownContributions,
    layers,
    note: '体积是估算：基础镜像来自本地快照表，包大小来自本地表，COPY 用实际文件字节；三者都不含运行时写盘与临时文件。',
  }
}

/**
 * 解析最终阶段里安装的包。
 * @param {object} stage 阶段
 * @returns {{bytes:number,known:Array<object>,unknown:Array<object>}} 包贡献
 */
function collectPackages(stage) {
  const known = []
  const unknown = []
  let bytes = 0
  for (const record of stage.instructions.filter((item) => item.instruction === 'RUN')) {
    for (const request of parseInstallCommands(record.args)) {
      for (const name of request.packages) {
        const size = PACKAGE_TABLE[request.manager]?.[name]
        if (typeof size === 'number') {
          bytes += size
          known.push({ manager: request.manager, name, bytes: size, line: record.line })
        } else {
          unknown.push({ manager: request.manager, name, line: record.line, reason: '本地包大小表里没有' })
        }
      }
    }
  }
  return { bytes, known, unknown }
}

/**
 * 从 RUN 命令里解析安装请求。
 * @param {string} args RUN 参数
 * @returns {Array<{manager:string,packages:string[]}>} 请求
 */
export function parseInstallCommands(args) {
  const requests = []
  const segments = String(args ?? '').split(/&&|;|\|\|/).map((segment) => segment.trim()).filter(Boolean)
  for (const segment of segments) {
    if (/(?:apt-get|apt)\s+install/i.test(segment)) {
      requests.push({ manager: 'apt', packages: tokensAfter(segment, /(?:apt-get|apt)\s+install\s+/) })
    } else if (/apk\s+add/i.test(segment)) {
      requests.push({ manager: 'apk', packages: tokensAfter(segment, /apk\s+add\s+/) })
    } else if (/pip3?\s+install/i.test(segment)) {
      requests.push({ manager: 'pip', packages: tokensAfter(segment, /pip3?\s+install\s+/) })
    } else if (/npm\s+install\s+-g|npm\s+i\s+-g/i.test(segment)) {
      requests.push({ manager: 'npm', packages: tokensAfter(segment, /npm\s+(?:install|i)\s+-g\s+/) })
    }
  }
  return requests.filter((request) => request.packages.length > 0)
}

/**
 * 取命令后面的包名（跳过 flags 与 `-r` 之类）。
 * @param {string} segment 命令
 * @param {RegExp} prefix 前缀
 * @returns {string[]} 包名
 */
function tokensAfter(segment, prefix) {
  const match = prefix.exec(segment)
  if (!match) return []
  const rest = segment.slice(match.index + match[0].length).split(/\s+/)
  const packages = []
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index].replace(/^['"]|['"]$/g, '')
    if (token === '') continue
    if (token.startsWith('-')) {
      // -r requirements.txt / -c constraints.txt：后面的文件名不是包名
      if (['-r', '--requirement', '-c', '--constraint', '-f', '--find-links'].includes(token)) index += 1
      continue
    }
    if (/^[@a-z0-9._/-]+$/i.test(token)) packages.push(token)
  }
  return packages
}

/**
 * 统计最终阶段 COPY/ADD 的本地字节。
 * @param {object} stage 阶段
 * @param {string} contextDir 构建上下文
 * @param {string[]} ignorePatterns .dockerignore 规则
 * @param {number} maxFiles 最多列多少个文件
 * @returns {Promise<{bytes:number,known:Array<object>,unknown:Array<object>}>} 拷贝贡献
 */
async function collectCopyBytes(stage, contextDir, ignorePatterns, maxFiles) {
  const known = []
  const unknown = []
  let bytes = 0
  for (const record of stage.instructions.filter((item) => item.instruction === 'COPY' || item.instruction === 'ADD')) {
    const args = record.args.trim()
    if (/--from=/i.test(args)) {
      unknown.push({ line: record.line, raw: record.raw, reason: '从别的构建阶段拷贝（--from），本包不构建镜像，算不出大小' })
      continue
    }
    const parts = args.split(/\s+/).filter((part) => !part.startsWith('--'))
    if (parts.length < 2) {
      unknown.push({ line: record.line, raw: record.raw, reason: 'COPY/ADD 参数不足，无法定位源' })
      continue
    }
    const sources = parts.slice(0, -1)
    let lineBytes = 0
    let lineKnown = true
    for (const source of sources) {
      if (/^https?:\/\//i.test(source)) {
        unknown.push({ line: record.line, source, reason: '远程 URL，内容不在上下文里' })
        lineKnown = false
        continue
      }
      const result = await measureSource(contextDir, source, ignorePatterns, maxFiles)
      if (result.status !== 'measured') {
        unknown.push({ line: record.line, source, reason: result.reason })
        lineKnown = false
        continue
      }
      lineBytes += result.bytes
    }
    if (lineKnown) {
      bytes += lineBytes
      known.push({ line: record.line, sources, bytes: lineBytes, instruction: record.instruction })
    }
  }
  return { bytes, known, unknown }
}

/**
 * 量一个 COPY 源的真实字节（目录递归、支持简单通配）。
 * @param {string} contextDir 上下文
 * @param {string} source 源
 * @param {string[]} ignorePatterns .dockerignore
 * @param {number} maxFiles 上限
 * @returns {Promise<{status:string,bytes?:number,reason?:string,files?:number}>} 结果
 */
async function measureSource(contextDir, source, ignorePatterns, maxFiles) {
  const realRoot = await realpath(contextDir).catch(() => resolve(contextDir))
  const normalized = source.replace(/^\.\//, '')
  if (normalized === '.' || normalized === '') {
    return measureDirectory(contextDir, contextDir, ignorePatterns, maxFiles)
  }
  if (isAbsolute(source)) {
    return { status: 'unknown', reason: `禁止跨上下文绝对路径: ${source}` }
  }
  const abs = resolve(contextDir, normalized)
  const relCheck = relative(resolve(contextDir), abs)
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    return { status: 'unknown', reason: `源路径越出构建上下文: ${source}` }
  }
  const linfo = await lstat(abs).catch(() => null)
  if (linfo?.isSymbolicLink()) {
    const rTarget = await realpath(abs).catch(() => null)
    const rRel = rTarget ? relative(realRoot, rTarget) : '..'
    if (!rTarget || rRel.startsWith('..') || isAbsolute(rRel)) {
      return { status: 'unknown', reason: `符号链接越出构建上下文已忽略: ${source}` }
    }
  }
  const info = await statOrNull(abs)
  if (info) {
    if (info.isDirectory()) return measureDirectory(contextDir, abs, ignorePatterns, maxFiles)
    if (info.isFile()) return { status: 'measured', bytes: info.size, files: 1 }
    return { status: 'unknown', reason: `${source} 不是普通文件或目录` }
  }
  if (/[*?]/.test(source)) {
    const matches = await globFiles(contextDir, source, ignorePatterns)
    if (matches.length === 0) return { status: 'unknown', reason: `通配 ${source} 在上下文里没匹配到文件` }
    let bytes = 0
    for (const file of matches.slice(0, maxFiles)) {
      const fileInfo = await statOrNull(join(contextDir, file))
      if (fileInfo?.isFile()) bytes += fileInfo.size
    }
    return { status: 'measured', bytes, files: matches.length }
  }
  return { status: 'unknown', reason: `上下文里找不到 ${source}` }
}

/**
 * 量一个目录的字节（跳过 .dockerignore 命中的路径）。
 * @param {string} contextDir 上下文
 * @param {string} dir 目录
 * @param {string[]} ignorePatterns 忽略规则
 * @param {number} maxFiles 上限
 * @returns {Promise<object>} 结果
 */
async function measureDirectory(contextDir, dir, ignorePatterns, maxFiles) {
  const realRoot = await realpath(contextDir).catch(() => resolve(contextDir))
  let bytes = 0
  let files = 0
  const queue = [dir]
  const regexes = ignorePatterns.map(patternToRegExp)
  while (queue.length > 0) {
    const current = queue.shift()
    const realCur = await realpath(current).catch(() => null)
    if (!realCur || relative(realRoot, realCur).startsWith('..')) continue
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const abs = join(current, entry.name)
      const rel = relative(contextDir, abs).split('\\').join('/')
      if (regexes.some((regex) => regex.test(rel))) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        queue.push(abs)
        continue
      }
      if (!entry.isFile()) continue
      const info = await statOrNull(abs)
      if (!info) continue
      bytes += info.size
      files += 1
      if (files > maxFiles) return { status: 'unknown', reason: `目录文件数超过上限 ${maxFiles}，算不准` }
    }
  }
  return { status: 'measured', bytes, files }
}

/**
 * 列上下文里匹配某通配的文件。
 * @param {string} contextDir 上下文
 * @param {string} glob 通配
 * @returns {Promise<string[]>} 相对路径
 */
async function globFiles(contextDir, glob, ignorePatterns = []) {
  const regex = patternToRegExp(glob)
  const ignoreRegexes = ignorePatterns.map(patternToRegExp)
  const out = []
  const queue = [contextDir]
  while (queue.length > 0) {
    const current = queue.shift()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const abs = join(current, entry.name)
      const rel = relative(contextDir, abs).split('\\').join('/')
      if (entry.isDirectory()) {
        queue.push(abs)
      } else if (entry.isFile() && regex.test(rel) && !ignoreRegexes.some((ignore) => ignore.test(rel))) {
        out.push(rel)
      }
    }
  }
  return out
}

/**
 * 通配 → 正则（`*` 不跨目录、`**` 跨目录、`?` 单字符）。
 * @param {string} pattern 通配
 * @returns {RegExp} 正则
 */
export function patternToRegExp(pattern) {
  const body = String(pattern)
    .replace(/^!/, '')
    .replace(/^\//, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/\u0000/g, '.*')
  return new RegExp(`^${body}(?:/.*)?$`)
}

/**
 * stat 或 null。
 * @param {string} path 路径
 * @returns {Promise<import('node:fs').Stats|null>} stat
 */
async function statOrNull(path) {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

/**
 * 读 .dockerignore（不存在返回 []）。
 * @param {string} contextDir 上下文
 * @returns {Promise<string[]>} 规则
 */
export async function readDockerignore(contextDir) {
  try {
    const text = await readFile(join(contextDir, '.dockerignore'), 'utf8')
    return text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'))
  } catch {
    return []
  }
}

export { dirname }
