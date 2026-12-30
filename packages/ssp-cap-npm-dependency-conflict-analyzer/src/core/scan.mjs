/**
 * 只读扫描：node_modules 目录树 + 项目 package.json + lock 文件。
 *
 * 边界（写进 README 与返回值，别让调用方以为它在跑 npm）：
 * - 只用 `node:fs` 的读 API：readdir / lstat / stat / realpath / readFile；
 * - **不写任何文件、不跑 install、不删任何东西、不联网**；
 * - 不扫 `.pnpm` / `.store` 这类内容寻址目录（否则同一个实例会被算两次副本），
 *   pnpm 的逻辑树是符号链接，按链接走、用 realpath 判断「是不是同一个实例」；
 * - 一切都有上限（包数、深度、体积统计条目数），超限就标 `truncated`，不假装扫完了。
 */

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

/** 默认上限：够扫真实项目的 node_modules，又不至于跑到天荒地老。 */
export const DEFAULT_LIMITS = {
  /** 最多记录多少个包副本 */
  maxPackages: 20000,
  /** 目录递归深度上限 */
  maxDepth: 24,
  /** 单个包做体积统计时最多看多少个文件/目录条目 */
  maxSizeEntries: 20000,
}

/** 扫描时跳过的目录名（点开头的一律跳过：.bin/.cache/.pnpm/.store/...）。 */
const SKIP_PREFIX = '.'

/**
 * 扫描一个项目目录（只读）。
 * @param {string} rootDir 项目根（含 package.json 与 node_modules）
 * @param {object} [options] 选项
 * @param {number} [options.maxPackages] 包数上限
 * @param {number} [options.maxDepth] 深度上限
 * @param {number} [options.maxSizeEntries] 体积统计条目上限
 * @param {boolean} [options.sizes] 是否统计体积（默认 true）
 * @returns {Promise<object>} 扫描结果（纯 JSON，可序列化）
 */
export async function scanProject(rootDir, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options }
  const root = rootDir
  const notes = []
  const truncated = { packages: false, depth: false, sizes: false }

  const project = await readManifest(join(root, 'package.json'))
  if (!project.ok) {
    notes.push(`项目根没有可读的 package.json（${project.reason}），仍会按目录树扫描 node_modules。`)
  }

  const packages = []
  const byName = new Map()
  const realPaths = new Map() // realPath -> 首次出现的逻辑路径
  const queue = [{ modulesDir: join(root, 'node_modules'), depth: 0 }]
  let scanned = 0

  while (queue.length > 0) {
    const { modulesDir, depth } = queue.shift()
    if (depth > limits.maxDepth) {
      truncated.depth = true
      continue
    }
    const entries = await safeReaddir(modulesDir)
    if (entries === null) continue

    for (const entry of entries) {
      if (entry.name.startsWith(SKIP_PREFIX)) continue

      // 作用域目录 @scope → 里面的每个子目录是一个包
      if (entry.name.startsWith('@')) {
        const scopeEntries = await safeReaddir(join(modulesDir, entry.name))
        for (const scoped of scopeEntries ?? []) {
          if (scoped.name.startsWith(SKIP_PREFIX)) continue
          if (scanned >= limits.maxPackages) { truncated.packages = true; break }
          const record = await readPackage(join(modulesDir, entry.name, scoped.name), root, depth, limits, notes)
          if (!record) continue
          scanned++
          commitPackage(record, packages, byName, realPaths)
          enqueueDeps(queue, record, depth)
        }
        continue
      }

      if (scanned >= limits.maxPackages) { truncated.packages = true; break }
      const record = await readPackage(join(modulesDir, entry.name), root, depth, limits, notes)
      if (!record) continue
      scanned++
      commitPackage(record, packages, byName, realPaths)
      enqueueDeps(queue, record, depth)
    }
  }

  if (truncated.packages) notes.push(`包数超过上限 ${limits.maxPackages}，只记录了前 ${packages.length} 个副本——结论可能不完整。`)
  if (truncated.depth) notes.push(`目录深度超过上限 ${limits.maxDepth}，更深层的 node_modules 没有扫。`)
  if (limits.sizeTruncated) {
    truncated.sizes = true
    notes.push('部分副本体积超过统计条目上限，sizeApprox: true 的体积是下限。')
  }

  const lock = await readLockfile(root, notes)
  const manager = detectPackageManager(root, lock)

  return {
    root,
    project,
    packages,
    // 内部用 Map：同名 → 副本记录数组（报告里只暴露 stats/结论，不直接序列化它）
    byName,
    realPathCount: realPaths.size,
    lock,
    packageManager: manager,
    notes,
    truncated,
    stats: {
      packages: packages.length,
      distinctNames: byName.size,
      // 同一个 realpath 被多条逻辑路径引用（pnpm 常态），不算重复副本
      sharedInstances: packages.filter((item) => item.sharedRealPath).length,
      symlinked: packages.filter((item) => item.symlinked).length,
      broken: packages.filter((item) => item.broken).length,
    },
    limits,
  }
}

/**
 * 记录一个包，并维护「同名 → 副本列表」。
 * @param {object} record 包记录
 * @param {object[]} packages 全部包
 * @param {Map<string, object[]>} byName 同名索引
 * @param {Map<string, string>} realPaths realpath → 首次逻辑路径
 * @returns {void}
 */
function commitPackage(record, packages, byName, realPaths) {
  const first = realPaths.get(record.realPath)
  if (first === undefined) realPaths.set(record.realPath, record.relDir)
  else record.sharedRealPath = true
  record.firstLogicalPath = first ?? record.relDir

  packages.push(record)
  const list = byName.get(record.name) ?? []
  list.push(record)
  byName.set(record.name, list)
}

/**
 * 把包自己的 node_modules 排进队列（符号链接包不往里走：它的依赖在真实路径旁边，由解析时处理）。
 * @param {Array<object>} queue 队列
 * @param {object} record 包记录
 * @param {number} depth 当前深度
 * @returns {void}
 */
function enqueueDeps(queue, record, depth) {
  if (record.symlinked) return
  queue.push({ modulesDir: join(record.dir, 'node_modules'), depth: depth + 1 })
}

/**
 * 读一个包目录：package.json + realpath + 体积。坏包只记录不抛。
 * @param {string} dir 包目录
 * @param {string} root 项目根
 * @param {number} depth 深度
 * @param {object} limits 上限
 * @param {string[]} notes 说明收集器
 * @returns {Promise<object|null>} 包记录；不是包时 null
 */
async function readPackage(dir, root, depth, limits, notes) {
  let info
  try {
    info = await lstat(dir)
  } catch {
    return null
  }
  const symlinked = info.isSymbolicLink()
  let realPath = dir
  let isDir = info.isDirectory()
  if (symlinked) {
    try {
      realPath = await realpath(dir)
      isDir = (await stat(realPath)).isDirectory()
    } catch {
      notes.push(`符号链接指向的目标不存在：${relative(root, dir)}（坏链接，已跳过）`)
      return null
    }
  }
  if (!isDir) return null

  const manifest = await readManifest(join(dir, 'package.json'))
  const fallbackName = dir.slice(dir.lastIndexOf(sep) + 1)
  const name = manifest.ok && typeof manifest.data.name === 'string' && manifest.data.name.length > 0
    ? manifest.data.name
    : fallbackName

  const record = {
    id: relative(root, dir),
    relDir: relative(root, dir),
    dir,
    realPath,
    ...(symlinked ? { symlinked: true, pnpmStore: realPath.includes(`${sep}.pnpm${sep}`) } : {}),
    name,
    version: typeof manifest.data?.version === 'string' ? manifest.data.version : null,
    depth,
    ok: manifest.ok,
    ...(manifest.ok ? {} : { broken: true, brokenReason: manifest.reason }),
    dependencies: pickDeps(manifest.data, 'dependencies'),
    devDependencies: pickDeps(manifest.data, 'devDependencies'),
    optionalDependencies: pickDeps(manifest.data, 'optionalDependencies'),
    peerDependencies: pickDeps(manifest.data, 'peerDependencies'),
    peerDependenciesMeta: pickPeerMeta(manifest.data),
  }

  if (limits.sizes === false) {
    record.sizeBytes = null
  } else {
    const size = await directorySize(realPath, limits.maxSizeEntries)
    record.sizeBytes = size.bytes
    record.sizeEntries = size.entries
    if (size.truncated) {
      record.sizeApprox = true
      limits.sizeTruncated = true
    }
  }
  return record
}

/**
 * 体积统计：只算文件，不进入子 node_modules（依赖各自算各自的），有条目上限。
 * @param {string} dir 目录
 * @param {number} maxEntries 最大条目数
 * @returns {Promise<{bytes:number, entries:number, truncated:boolean}>} 统计
 */
async function directorySize(dir, maxEntries) {
  const stack = [dir]
  let bytes = 0
  let entries = 0
  let truncated = false

  while (stack.length > 0) {
    const current = stack.pop()
    const items = await safeReaddir(current, true)
    if (items === null) continue
    for (const item of items) {
      entries++
      if (entries > maxEntries) return { bytes, entries, truncated: true }
      if (item.name === 'node_modules') continue
      const path = join(current, item.name)
      if (item.isDirectory()) { stack.push(path); continue }
      if (item.isSymbolicLink()) continue // 计链接不算体积，避免重复计
      try {
        const fileStat = await stat(path)
        bytes += fileStat.size
      } catch {
        // 读不到就跳过（权限/竞态），不中断整体扫描
      }
    }
  }
  return { bytes, entries, truncated }
}

/**
 * 读 package.json（坏 JSON 也不抛）。
 * @param {string} path 路径
 * @returns {Promise<{ok:boolean, data?:object, reason?:string}>} 结果
 */
export async function readManifest(path) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? '文件不存在' : `读不出来（${error?.code ?? '未知'}）` }
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, reason: 'package.json 不是一个 JSON 对象' }
    }
    return { ok: true, data }
  } catch (error) {
    return { ok: false, reason: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 只挑出字符串值的依赖表（畸形条目丢掉并保留原样说明由调用方决定）。
 * @param {any} manifest package.json
 * @param {string} field 字段名
 * @returns {Record<string,string>} 依赖表
 */
function pickDeps(manifest, field) {
  const table = manifest?.[field]
  if (table === null || typeof table !== 'object' || Array.isArray(table)) return {}
  const out = {}
  for (const [name, spec] of Object.entries(table)) {
    if (typeof spec === 'string') out[name] = spec
  }
  return out
}

/**
 * peerDependenciesMeta：只关心 optional 标记。
 * @param {any} manifest package.json
 * @returns {Record<string,{optional:boolean}>} 元数据
 */
function pickPeerMeta(manifest) {
  const table = manifest?.peerDependenciesMeta
  if (table === null || typeof table !== 'object' || Array.isArray(table)) return {}
  const out = {}
  for (const [name, meta] of Object.entries(table)) {
    out[name] = { optional: meta?.optional === true }
  }
  return out
}

/**
 * readdir 的安全版本：不存在/权限不足返回 null。
 * @param {string} dir 目录
 * @param {boolean} [withTypes] 是否带类型
 * @returns {Promise<Array<any>|null>} 条目或 null
 */
async function safeReaddir(dir, withTypes = true) {
  try {
    return await readdir(dir, withTypes ? { withFileTypes: true } : undefined)
  } catch {
    return null
  }
}

/**
 * 从某个目录向上找 `node_modules/<name>`（Node 的解析语义，符号链接包从 realpath 起算）。
 * @param {string} startDir 起始目录（一般是包的 realPath）
 * @param {string} name 包名
 * @returns {Promise<{dir:string, manifest:{ok:boolean, data?:object}, via:string}|null>} 解析结果
 */
export async function resolvePackageFrom(startDir, name, stopAtRoot = null) {
  let current = startDir
  for (;;) {
    // 已经在一个 node_modules 里时，先看同级（Node 会顺着 node_modules 链走）
    const candidate = current.endsWith(`${sep}node_modules`)
      ? join(current, name)
      : join(current, 'node_modules', name)
    const manifest = await readManifest(join(candidate, 'package.json'))
    if (manifest.ok) return { dir: candidate, manifest, via: candidate }
    if (stopAtRoot) {
      const relCur = relative(stopAtRoot, current)
      if (relCur === '' || relCur.startsWith('..')) return null
    }
    const parent = current.slice(0, current.lastIndexOf(sep))
    if (parent === current || parent.length === 0) return null
    current = parent
  }
}

/**
 * 读 lock 文件：支持 package-lock.json / npm-shrinkwrap.json；pnpm/yarn 只记录「未解析」。
 * @param {string} root 项目根
 * @param {string[]} notes 说明收集器
 * @returns {Promise<object>} lock 信息
 */
export async function readLockfile(root, notes) {
  const npmPaths = ['package-lock.json', 'npm-shrinkwrap.json']
  for (const name of npmPaths) {
    const manifest = await readManifest(join(root, name))
    if (!manifest.ok) continue
    const parsed = parseNpmLock(manifest.data)
    if (parsed.entries.size === 0) {
      notes.push(`${name} 存在但没解析出任何 node_modules 条目（lockfileVersion=${parsed.lockfileVersion ?? '未知'}）。`)
    }
    return { kind: 'npm', file: name, ...parsed, entries: [...parsed.entries.entries()].map(([path, info]) => ({ path, ...info })) }
  }

  const others = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
  ]
  for (const [name, kind] of others) {
    try {
      await stat(join(root, name))
    } catch {
      continue
    }
    notes.push(`${name} 未解析（零依赖实现不带 YAML/lock 解析器），所以「lock 与 node_modules 一致性」只覆盖 package-lock.json。`)
    return { kind, file: name, parsed: false }
  }
  return { kind: 'none', file: null, parsed: false }
}

/**
 * 解析 npm lock（v1 的 dependencies 树 / v2 v3 的 packages 表）。
 * @param {object} lock package-lock.json 内容
 * @returns {{lockfileVersion:number|string|undefined, entries:Map<string,{version:string|null}>}} 解析结果
 */
export function parseNpmLock(lock) {
  const entries = new Map()
  if (lock === null || typeof lock !== 'object') return { lockfileVersion: undefined, entries }
  const lockfileVersion = lock.lockfileVersion

  if (lock.packages && typeof lock.packages === 'object') {
    for (const [path, info] of Object.entries(lock.packages)) {
      if (path === '') continue // 根项目自己
      if (!info || typeof info !== 'object') continue
      if (info.link === true) {
        entries.set(path, { version: null, link: true, resolved: info.resolved ?? null })
        continue
      }
      entries.set(path, {
        version: typeof info.version === 'string' ? info.version : null,
        ...(info.dev ? { dev: true } : {}),
        ...(info.peer ? { peer: true } : {}),
        ...(info.optional ? { optional: true } : {}),
      })
    }
    return { lockfileVersion, entries }
  }

  // v1：dependencies 是嵌套树
  const walk = (deps, prefix) => {
    if (!deps || typeof deps !== 'object') return
    for (const [name, info] of Object.entries(deps)) {
      const path = `${prefix}node_modules/${name}`
      if (info && typeof info === 'object') {
        entries.set(path, { version: typeof info.version === 'string' ? info.version : null })
        walk(info.dependencies, `${path}/`)
      }
    }
  }
  walk(lock.dependencies, '')
  return { lockfileVersion, entries }
}

/**
 * 判断包管理器（看 lock 文件）。
 * @param {string} root 项目根
 * @param {object} lock 已读到的 lock 信息
 * @returns {{name:string, lockfile:string|null, confidence:'detected'|'guessed'}} 包管理器
 */
export function detectPackageManager(root, lock) {
  if (lock?.file) return { name: lock.kind, lockfile: lock.file, confidence: 'detected' }
  void root
  return { name: 'unknown', lockfile: null, confidence: 'guessed' }
}

/**
 * 找出相对 root 的所有 node_modules 深度（调试/展示用，不参与判定）。
 * @param {object[]} packages 包列表
 * @returns {number} 最大深度
 */
export function maxDepthOf(packages) {
  return packages.reduce((max, item) => Math.max(max, item.depth), 0)
}
