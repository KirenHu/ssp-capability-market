/**
 * semver 子集：解析、比较、满足判断。零依赖，所以只实现 npm 语义里真正用得上的部分。
 *
 * 支持：精确版本 `1.2.3`、部分版本 `1` / `1.2`、`^` `~` `>=` `>` `<=` `<` `=`、
 *       `*` / `x` / 空串（任意版本）、空格分隔的 AND 比较器、`||` 的 OR、连字符区间 `1.2.3 - 2.3.4`、
 *       预发布版本（按 npm 规则：只有同 [major,minor,patch] 且带预发布比较器时才可能匹配）。
 *
 * **不支持的 spec 不猜**：`file:` `link:` `workspace:` `npm:` 别名、git 地址、URL、`latest` 这类 dist-tag
 * 一律归类为 `unknown`，调用方必须把它们列成「未判定」而不是「冲突」。
 * 这是本包的核心态度之一：不确定的事要显式说出来，不能默认当合规。
 */

/** 版本号解析结果。 */
export const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

/** 看起来像 `file:` / `git+` / URL / 别名这类非 semver 的依赖 spec。 */
const NON_SEMVER_PREFIXES = [
  'file:', 'link:', 'workspace:', 'portal:', 'npm:', 'patch:',
  'git+', 'git:', 'github:', 'gitlab:', 'bitbucket:',
  'http:', 'https:', 'ssh:', './', '../', '/', '~/',
]

/**
 * 解析一个版本号。
 * @param {unknown} input 版本字符串
 * @returns {{major:number, minor:number, patch:number, prerelease:string[], build:string[], raw:string}|null} 版本对象或 null
 */
export function parseVersion(input) {
  const text = String(input ?? '').trim()
  const match = VERSION_RE.exec(text)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ? match[5].split('.') : [],
    raw: text,
  }
}

/**
 * 比较两个版本（含预发布规则）。
 * @param {string|object} a 版本 a
 * @param {string|object} b 版本 b
 * @returns {number} a<b 为负，相等 0，a>b 为正
 */
export function compareVersions(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a
  const right = typeof b === 'string' ? parseVersion(b) : b
  if (!left || !right) throw new Error(`不是合法版本号：${String(a)} / ${String(b)}`)

  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }

  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1 // 正式版 > 预发布
  if (rightPre.length === 0) return -1

  const length = Math.max(leftPre.length, rightPre.length)
  for (let i = 0; i < length; i++) {
    const x = leftPre[i]
    const y = rightPre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
      continue
    }
    if (xNum !== yNum) return xNum ? -1 : 1 // 数字标识符 < 字母标识符
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * 判断一个 spec 属于哪一类：能不能用 semver 判、还是得按「未判定」处理。
 * @param {unknown} range 依赖 spec
 * @returns {'any'|'semver'|'unknown'} 分类
 */
export function classifyRange(range) {
  const text = String(range ?? '').trim()
  if (text === '' || text === '*' || text === 'x' || text === 'X') return 'any'
  const lower = text.toLowerCase()
  if (NON_SEMVER_PREFIXES.some((prefix) => lower.startsWith(prefix))) return 'unknown'
  if (/^[a-z][a-z0-9-]*$/.test(lower) && !/^\d/.test(lower)) return 'unknown' // dist-tag: latest / next / beta
  return 'semver'
}

/**
 * 把 `^1.2.3` 这类比较器展开成上下界。
 * @param {string} token 单个比较器
 * @returns {{op:string, version:object}|null} 比较器；无法解析返回 null
 */
function parseComparator(token) {
  const text = String(token).trim()
  if (text === '' || text === '*' || text === 'x' || text === 'X') return { op: '*', version: null }

  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(text)
  if (!match) return null
  const op = match[1] ?? ''
  const body = match[2].trim()

  // 部分版本：1 / 1.2 / 1.x（完整三段版本走下面的通用路径）
  const partial = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(body)
  const partialMinor = partial?.[2] === undefined || /[xX*]/.test(partial[2]) ? undefined : Number(partial[2])
  const partialPatch = partial?.[3] === undefined || /[xX*]/.test(partial[3]) ? undefined : Number(partial[3])
  const isPartial = Boolean(partial) && (partialMinor === undefined || partialPatch === undefined)
  if (isPartial && (!body.includes('-') || op !== '')) {
    const major = Number(partial[1])
    const minor = partialMinor
    const patch = partialPatch

    if (minor === undefined) {
      if (op === '^' || op === '' || op === '=' || op === '~') return { op: 'range', version: null, lower: `${major}.0.0`, upper: `${major + 1}.0.0`, upperInclusive: false }
      return { op: `${op}${major}.0.0`, version: parseVersion(`${major}.0.0`) }
    }
    if (patch === undefined) {
      if (op === '~') return { op: 'range', version: null, lower: `${major}.${minor}.0`, upper: `${major}.${minor + 1}.0`, upperInclusive: false }
      if (op === '^') {
        if (major > 0) return { op: 'range', version: null, lower: `${major}.${minor}.0`, upper: `${major + 1}.0.0`, upperInclusive: false }
        return { op: 'range', version: null, lower: `${major}.${minor}.0`, upper: `${major}.${minor + 1}.0`, upperInclusive: false }
      }
      if (op === '' || op === '=') return { op: 'range', version: null, lower: `${major}.${minor}.0`, upper: `${major}.${minor + 1}.0`, upperInclusive: false }
      return { op: `${op}${major}.${minor}.0`, version: parseVersion(`${major}.${minor}.0`) }
    }
    return { op, version: parseVersion(`${major}.${minor}.${patch}`) }
  }

  const version = parseVersion(body)
  if (!version) return null

  switch (op) {
    case '^': {
      const upper = version.major > 0
        ? `${version.major + 1}.0.0`
        : version.minor > 0
          ? `0.${version.minor + 1}.0`
          : `0.0.${version.patch + 1}`
      return { op: 'range', version: null, lower: version.raw, upper, upperInclusive: false }
    }
    case '~': {
      const upper = `${version.major}.${version.minor + 1}.0`
      return { op: 'range', version: null, lower: version.raw, upper, upperInclusive: false }
    }
    case '':
    case '=': return { op: 'range', version: null, lower: version.raw, upper: version.raw, upperInclusive: true }
    default: return { op, version }
  }
}

/**
 * 判断版本是否满足一个比较器组（AND）。
 * @param {object} version 版本
 * @param {Array<object>} comparators 比较器
 * @returns {boolean} 是否满足
 */
function satisfiesComparators(version, comparators) {
  // npm 预发布规则：版本带 prerelease 时，必须存在同 [major,minor,patch] 且带 prerelease 的比较器
  if (version.prerelease.length > 0) {
    const anchor = `${version.major}.${version.minor}.${version.patch}`
    const allows = comparators.some((comparator) => {
      const candidate = comparator.version ?? (comparator.lower ? parseVersion(comparator.lower) : null)
      return candidate && candidate.prerelease.length > 0 && `${candidate.major}.${candidate.minor}.${candidate.patch}` === anchor
    })
    if (!allows) return false
  }

  for (const comparator of comparators) {
    if (comparator.op === '*') continue
    if (comparator.op === 'range') {
      const lower = parseVersion(comparator.lower)
      if (lower && compareVersions(version, lower) < 0) return false
      const upper = parseVersion(comparator.upper)
      if (upper) {
        const order = compareVersions(version, upper)
        if (comparator.upperInclusive ? order > 0 : order >= 0) return false
      }
      continue
    }
    const target = comparator.version
    if (!target) return false
    const order = compareVersions(version, target)
    switch (comparator.op) {
      case '>=': if (order < 0) return false; break
      case '>': if (order <= 0) return false; break
      case '<=': if (order > 0) return false; break
      case '<': if (order >= 0) return false; break
      default: return false
    }
  }
  return true
}

/**
 * 把一个区间字符串拆成比较器组的数组（OR 语义）。
 * @param {string} range 区间
 * @returns {Array<Array<object>>|null} 比较器组；解析失败返回 null
 */
function parseRangeSet(range) {
  const orParts = String(range).split('||').map((part) => part.trim())
  const sets = []

  for (const part of orParts) {
    if (part === '') {
      sets.push([{ op: '*', version: null }])
      continue
    }

    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(part)
    if (hyphen) {
      const lower = parseComparator(`>=${hyphen[1]}`)
      const upper = parseComparator(`<=${hyphen[2]}`)
      if (!lower || !upper) return null
      sets.push([lower, upper])
      continue
    }

    const tokens = part.replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/).filter(Boolean)
    const comparators = []
    for (const token of tokens) {
      const comparator = parseComparator(token)
      if (!comparator) return null
      comparators.push(comparator)
    }
    sets.push(comparators.length > 0 ? comparators : [{ op: '*', version: null }])
  }
  return sets
}

/**
 * 判断版本是否满足一个依赖区间。
 * @param {string} version 版本
 * @param {string} range 依赖区间
 * @returns {{ok:boolean, satisfied?:boolean, reason?:string}} 判定结果；`ok:false` 表示无法判定（不猜）
 */
export function satisfies(version, range) {
  const kind = classifyRange(range)
  if (kind === 'any') return { ok: true, satisfied: true }
  if (kind === 'unknown') return { ok: false, reason: `不是 semver 区间（${String(range)}），按未判定处理` }

  const parsedVersion = parseVersion(version)
  if (!parsedVersion) return { ok: false, reason: `不是合法版本号（${String(version)}）` }

  const sets = parseRangeSet(String(range))
  if (!sets) return { ok: false, reason: `区间写法超出本实现的子集（${String(range)}）` }

  return { ok: true, satisfied: sets.some((comparators) => satisfiesComparators(parsedVersion, comparators)) }
}

/**
 * 找出「能同时满足一组区间」的版本：先用已装版本试，再试各区间下界。
 * 用来判断重复副本是否真的不可调和（能不能 dedupe 成一份）。
 * @param {string[]} ranges 依赖区间列表
 * @param {string[]} [candidates] 候选版本（一般是已安装的版本）
 * @returns {{reconcilable:boolean, version?:string, reason?:string}} 结论
 */
export function findCommonVersion(ranges, candidates = []) {
  const unknown = []
  const semverRanges = []
  for (const range of ranges) {
    const kind = classifyRange(range)
    if (kind === 'unknown') unknown.push(range)
    else if (kind === 'semver') semverRanges.push(range)
  }
  if (unknown.length > 0) {
    return { reconcilable: false, reason: `有 ${unknown.length} 个非 semver 区间未判定：${unknown.join('、')}` }
  }
  if (semverRanges.length === 0) {
    const first = candidates.find((candidate) => parseVersion(candidate))
    return first ? { reconcilable: true, version: first } : { reconcilable: false, reason: '没有可用候选版本' }
  }

  const pool = [...new Set([
    ...candidates.filter((candidate) => parseVersion(candidate)),
    ...semverRanges.map(lowestVersionOf).filter(Boolean),
  ])]
    .filter((candidate) => parseVersion(candidate))
    .sort((a, b) => compareVersions(b, a)) // 从高到低：优先建议升级到高版本

  for (const candidate of pool) {
    const all = semverRanges.every((range) => satisfies(candidate, range).satisfied === true)
    if (all) return { reconcilable: true, version: candidate }
  }
  return { reconcilable: false, reason: `${semverRanges.length} 个区间没有交集` }
}

/**
 * 取一个区间的下界版本（用于候选项）。
 * @param {string} range 区间
 * @returns {string|null} 版本或 null
 */
function lowestVersionOf(range) {
  const sets = parseRangeSet(range)
  if (!sets || sets.length === 0) return null
  for (const comparator of sets[0]) {
    if (comparator.op === 'range' && comparator.lower) return comparator.lower
    if (comparator.version) return comparator.version.raw
  }
  return null
}
