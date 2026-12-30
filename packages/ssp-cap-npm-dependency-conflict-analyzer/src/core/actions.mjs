/**
 * 四个动作的判定逻辑：why / dupes / conflicts / fix-plan。
 *
 * 判定纪律（只读审慎口径）：
 * - 能算准的（同一 realpath 的两条逻辑路径 ≠ 两份副本）必须算准；
 * - 算不准的（`file:` / `npm:` 别名 / git / dist-tag）一律标 `unevaluated`，**不当成冲突**；
 * - `peerDependenciesMeta.optional === true` 的缺失只是 `info`，不是红色错误；
 * - 每条结论都带「包名 + 路径 + 版本 + 被谁要」，能直接照着删/升/加。
 */

import { dirname, join } from 'node:path'

import { classifyRange, findCommonVersion, satisfies } from './version.mjs'
import { resolvePackageFrom, scanProject } from './scan.mjs'
import { humanBytes } from './format.mjs'

/** 严重度排序（输出用）。 */
const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 }

/**
 * 建立「谁依赖谁」的边：项目根 + 每个包的所有依赖逐条解析（只读）。
 * @param {object} scan scanProject 的结果
 * @returns {Promise<{edges:Array<object>, unresolved:string[]}>} 依赖边
 */
export async function buildEdges(scan) {
  const edges = []
  const unresolved = []

  const startPoints = [{
    from: '(project)',
    fromName: scan.project.ok ? (scan.project.data.name ?? '(project)') : '(project)',
    fromVersion: scan.project.ok ? (scan.project.data.version ?? null) : null,
    dir: scan.root,
    kinds: [
      ['dependencies', scan.project.data?.dependencies],
      ['devDependencies', scan.project.data?.devDependencies],
      ['optionalDependencies', scan.project.data?.optionalDependencies],
      ['peerDependencies', scan.project.data?.peerDependencies],
    ],
  }]

  for (const pkg of scan.packages) {
    startPoints.push({
      from: pkg.id,
      fromName: pkg.name,
      fromVersion: pkg.version,
      dir: pkg.realPath,
      kinds: [
        ['dependencies', pkg.dependencies],
        ['optionalDependencies', pkg.optionalDependencies],
        ['peerDependencies', pkg.peerDependencies],
      ],
    })
  }

  for (const point of startPoints) {
    for (const [kind, table] of point.kinds) {
      if (!table || typeof table !== 'object') continue
      for (const [name, spec] of Object.entries(table)) {
        const resolved = await resolvePackageFrom(point.dir, name, scan.root)
        const rangeKind = classifyRange(spec)
        const target = resolved
          ? {
              id: relativeId(scan.root, resolved.dir),
              name: resolved.manifest.data?.name ?? name,
              version: typeof resolved.manifest.data?.version === 'string' ? resolved.manifest.data.version : null,
            }
          : null
        const verdict = target && target.version && rangeKind === 'semver'
          ? satisfies(target.version, spec)
          : null
        const edge = {
          from: point.from,
          fromName: point.fromName,
          fromVersion: point.fromVersion,
          kind,
          name,
          spec,
          rangeKind,
          resolved: target,
          satisfies: verdict ? verdict.satisfied : null,
          ...(verdict && verdict.ok === false ? { unevaluated: verdict.reason } : {}),
        }
        edges.push(edge)
        if (!target) unresolved.push(`${point.from} → ${name}@${spec}（${kind}）`)
      }
    }
  }

  return { edges, unresolved }
}

/**
 * 相对 root 的路径（跨平台统一用 /）。
 * @param {string} root 项目根
 * @param {string} abs 绝对路径
 * @returns {string} 相对路径
 */
function relativeId(root, abs) {
  const rel = abs.startsWith(root) ? abs.slice(root.length) : abs
  return rel.replace(/^\//, '').replace(/\\/g, '/')
}

/**
 * 动作：why —— 某个包为什么在这儿、为什么装了两份、被谁拉进来。
 * @param {object} scan 扫描结果
 * @param {Array<object>} edges 依赖边
 * @param {string} packageName 包名
 * @returns {object} 结果
 */
export function actionWhy(scan, edges, packageName) {
  const name = String(packageName ?? '').trim()
  if (name.length === 0) {
    return { action: 'why', ok: false, error: { code: 'missing_package', message: 'why 需要给包名，例如 npm_dep_why({project_dir:".", package_name:"react"})' } }
  }

  const copies = scan.byName.get(name) ?? []
  const instances = uniqueInstances(copies)
  const projectDeclaration = readProjectDeclaration(scan, name)
  const incoming = edges.filter((edge) => edge.name === name && edge.resolved !== null)

  const declarations = incoming.map((edge) => ({
    from: edge.fromName,
    fromVersion: edge.fromVersion,
    kind: edge.kind,
    spec: edge.spec,
    rangeKind: edge.rangeKind,
    resolvedVersion: edge.resolved?.version ?? null,
    resolvedPath: edge.resolved?.id ?? null,
    satisfies: edge.satisfies,
    ...(edge.unevaluated ? { unevaluated: edge.unevaluated } : {}),
  }))

  const distinctVersions = [...new Set(instances.map((item) => item.version).filter(Boolean))]
  const requestedRanges = [...new Set(incoming
    .filter((edge) => edge.rangeKind === 'semver')
    .map((edge) => edge.spec))]
  const reconcilable = distinctVersions.length > 1
    ? findCommonVersion(requestedRanges, distinctVersions)
    : null

  const explanation = buildWhyExplanation({ name, instances, distinctVersions, declarations, projectDeclaration, reconcilable })

  return {
    action: 'why',
    ok: true,
    package: name,
    found: instances.length > 0,
    copyCount: instances.length,
    linkedCopyCount: copies.length,
    versions: distinctVersions,
    copies: instances.map((item) => ({
      version: item.version,
      path: item.relDir,
      sizeBytes: item.sizeBytes,
      sizeHuman: humanBytes(item.sizeBytes),
      hoisted: item.depth === 0,
      depth: item.depth,
      ...(item.symlinked ? { symlinked: true, realPath: item.realPath } : {}),
      ...(item.broken ? { broken: true } : {}),
      requiredBy: edges
        .filter((edge) => edge.resolved?.id === item.relDir)
        .map((edge) => ({ from: edge.fromName, fromVersion: edge.fromVersion, kind: edge.kind, spec: edge.spec })),
    })),
    projectDeclaration,
    declarations,
    reconcilable,
    explanation,
    notes: scan.notes,
    truncated: scan.truncated,
  }
}

/**
 * 拼一句人话解释（why 的核心产出）。
 * @param {object} input 输入
 * @returns {string} 解释
 */
function buildWhyExplanation({ name, instances, distinctVersions, declarations, projectDeclaration, reconcilable }) {
  if (instances.length === 0) {
    const hint = projectDeclaration.length > 0
      ? `项目 package.json 里声明了它，但 node_modules 里没有装（${projectDeclaration.map((d) => `${d.kind}: ${d.spec}`).join('、')}）。`
      : '项目也没声明它——可能只是别处 require 的，或者根本没装。'
    return `${name} 没出现在 node_modules 里。${hint}`
  }
  if (instances.length === 1) {
    const copy = instances[0]
    const who = declarations.length > 0
      ? `被 ${declarations.length} 处依赖要（${[...new Set(declarations.map((d) => `${d.from}@${d.fromVersion ?? '?'}`))].slice(0, 4).join('、')}）`
      : '没有找到依赖边（可能只被 require 用而没声明）'
    return `${name} 只装了一份：${copy.version ?? '(版本未知)'} 在 ${copy.relDir}；${who}。`
  }

  const ranges = [...new Set(declarations.filter((d) => d.rangeKind === 'semver').map((d) => d.spec))]
  const skew = distinctVersions.length > 1
    ? `装了 ${instances.length} 份、${distinctVersions.length} 个版本（${distinctVersions.join(' / ')}）`
    : `装了 ${instances.length} 份，但版本相同（${distinctVersions[0] ?? '未知'}）`
  const cause = ranges.length > 1
    ? `，要求方给的区间互不重叠：${ranges.slice(0, 6).join(' ｜ ')}`
    : ''
  const verdict = reconcilable
    ? reconcilable.reconcilable
      ? `；这些区间其实能用一个版本（${reconcilable.version}）满足，可以试 npm dedupe。`
      : `；${reconcilable.reason}，单靠 dedupe 消不掉。`
    : '。'
  return `${skew}${cause}${verdict}`
}

/**
 * 读项目根 package.json 里对某个包的声明。
 * @param {object} scan 扫描结果
 * @param {string} name 包名
 * @returns {Array<{kind:string, spec:string}>} 声明
 */
function readProjectDeclaration(scan, name) {
  const out = []
  if (!scan.project.ok) return out
  for (const kind of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const table = scan.project.data[kind]
    if (table && typeof table === 'object' && typeof table[name] === 'string') out.push({ kind, spec: table[name] })
  }
  return out
}

/**
 * 动作：dupes —— 扫描重复模块副本。
 * @param {object} scan 扫描结果
 * @param {Array<object>} edges 依赖边
 * @param {{minCopies?:number}} [options] 选项
 * @returns {object} 结果
 */
export function actionDupes(scan, edges, options = {}) {
  const minCopies = Math.max(2, Number(options.minCopies) || 2)
  const groups = []

  for (const [name, copies] of scan.byName.entries()) {
    const instances = uniqueInstances(copies)
    if (instances.length < minCopies) continue

    const versions = [...new Set(instances.map((item) => item.version).filter(Boolean))]
    const sizes = instances.map((item) => item.sizeBytes ?? 0)
    const totalBytes = sizes.reduce((sum, value) => sum + value, 0)
    const keep = Math.max(...sizes, 0)
    const requestedRanges = [...new Set(edges
      .filter((edge) => edge.name === name && edge.rangeKind === 'semver')
      .map((edge) => edge.spec))]
    const reconcilable = findCommonVersion(requestedRanges, versions)

    groups.push({
      name,
      copyCount: instances.length,
      versions,
      sameVersion: versions.length === 1,
      totalBytes,
      totalHuman: humanBytes(totalBytes),
      wastedBytes: Math.max(0, totalBytes - keep),
      wastedHuman: humanBytes(Math.max(0, totalBytes - keep)),
      reconcilable,
      copies: instances.map((item) => ({
        version: item.version,
        path: item.relDir,
        sizeBytes: item.sizeBytes,
        sizeHuman: humanBytes(item.sizeBytes),
        hoisted: item.depth === 0,
        depth: item.depth,
        ...(item.symlinked ? { symlinked: true, realPath: item.realPath } : {}),
        ...(item.sizeApprox ? { sizeApprox: true } : {}),
        ...(item.broken ? { broken: true } : {}),
        requiredBy: edges
          .filter((edge) => edge.resolved?.id === item.relDir)
          .map((edge) => ({ from: edge.fromName, fromVersion: edge.fromVersion, spec: edge.spec, kind: edge.kind })),
      })),
    })
  }

  groups.sort((a, b) => b.wastedBytes - a.wastedBytes || a.name.localeCompare(b.name))

  const wastedBytes = groups.reduce((sum, group) => sum + group.wastedBytes, 0)
  const extraCopies = groups.reduce((sum, group) => sum + group.copyCount - 1, 0)

  return {
    action: 'dupes',
    ok: true,
    minCopies,
    duplicateGroups: groups.length,
    extraCopies,
    wastedBytes,
    wastedHuman: humanBytes(wastedBytes),
    groups,
    summary: groups.length === 0
      ? '没有重复副本：每个包都只装了一份。'
      : `发现 ${groups.length} 个包有多份副本，共多出 ${extraCopies} 份、可回收约 ${humanBytes(wastedBytes)}（口径：总和 − 最大的一份）。`,
    notes: scan.notes,
    truncated: scan.truncated,
  }
}

/**
 * 动作：conflicts —— peer 冲突、缺依赖、多版本、lock 漂移。
 * @param {object} scan 扫描结果
 * @param {Array<object>} edges 依赖边
 * @returns {object} 结果
 */
export function actionConflicts(scan, edges, peerIndex = new Map()) {
  const issues = []
  const pushIssue = (issue) => issues.push({ severity: 'error', ...issue })

  // 1) peer 依赖
  const peerSeen = new Set()
  for (const pkg of scan.packages) {
    const peerEntries = Object.entries(pkg.peerDependencies ?? {})
    if (peerEntries.length === 0) continue
    for (const [peerName, spec] of peerEntries) {
      const optional = pkg.peerDependenciesMeta?.[peerName]?.optional === true
      const key = `${pkg.name}@${pkg.version}→${peerName}`
      if (peerSeen.has(key)) continue
      peerSeen.add(key)

      const target = peerIndex.get(resolveKey(pkg.realPath, peerName)) ?? null
      const rangeKind = classifyRange(spec)
      const base = {
        kind: 'peer',
        package: pkg.name,
        packageVersion: pkg.version,
        packagePath: pkg.relDir,
        peer: peerName,
        required: spec,
        optional,
      }

      if (!target) {
        pushIssue({
          ...base,
          kind: optional ? 'peer-optional-missing' : 'peer-missing',
          severity: optional ? 'info' : 'error',
          message: optional
            ? `${pkg.name}@${pkg.version} 的可选 peer ${peerName}@${spec} 没装——按 optional 语义这不算问题。`
            : `${pkg.name}@${pkg.version} 要求 peer ${peerName}@${spec}，但整棵树上找不到它。`,
        })
        continue
      }
      if (rangeKind === 'unknown') {
        pushIssue({
          ...base,
          kind: 'peer-unevaluated',
          severity: 'info',
          found: { version: target.version, path: target.id },
          message: `${pkg.name}@${pkg.version} 的 peer ${peerName} 写了非 semver 区间（${spec}），本实现不猜，按未判定记录。`,
        })
        continue
      }
      const verdict = target.version ? satisfies(target.version, spec) : { ok: false, reason: 'provider 没有版本号' }
      if (verdict.ok === false) {
        pushIssue({
          ...base,
          kind: 'peer-unevaluated',
          severity: 'info',
          found: { version: target.version, path: target.id },
          message: `${pkg.name}@${pkg.version} 的 peer ${peerName}@${spec} 无法判定：${verdict.reason}`,
        })
        continue
      }
      if (verdict.satisfied === false) {
        pushIssue({
          ...base,
          kind: 'peer-mismatch',
          severity: 'error',
          found: { version: target.version, path: target.id },
          message: `${pkg.name}@${pkg.version} 要求 peer ${peerName}@${spec}，实际装的是 ${target.version}（${target.id}）。`,
        })
      }
    }
  }

  // 2) 多版本：同一包出现多个版本
  for (const [name, copies] of scan.byName.entries()) {
    const instances = uniqueInstances(copies)
    const versions = [...new Set(instances.map((item) => item.version).filter(Boolean))]
    if (versions.length < 2) continue
    const requesters = edges.filter((edge) => edge.name === name && edge.rangeKind === 'semver')
    const ranges = [...new Set(requesters.map((edge) => edge.spec))]
    const reconcilable = findCommonVersion(ranges, versions)
    pushIssue({
      kind: 'multi-version',
      severity: reconcilable.reconcilable ? 'info' : 'warn',
      package: name,
      versions,
      copies: instances.map((item) => ({ version: item.version, path: item.relDir })),
      requiredBy: requesters.map((edge) => ({ from: edge.fromName, fromVersion: edge.fromVersion, spec: edge.spec })),
      reconcilable,
      message: `同一包装了 ${versions.length} 个版本（${versions.join(' / ')}）${reconcilable.reconcilable ? `，可以用 ${reconcilable.version} 统一` : `，${reconcilable.reason}`}。`,
    })
  }

  // 3) 缺依赖（声明了但解析不到）。peer 有自己的 kind，不在这里重复报
  const missing = edges.filter((edge) => edge.resolved === null && edge.kind !== 'peerDependencies')
  for (const edge of missing) {
    pushIssue({
      kind: 'missing-dependency',
      severity: 'error',
      package: edge.fromName,
      packageVersion: edge.fromVersion,
      dependency: edge.name,
      required: edge.spec,
      dependencyKind: edge.kind,
      message: `${edge.fromName}@${edge.fromVersion ?? '?'} 声明了 ${edge.kind} ${edge.name}@${edge.spec}，但解析不到它。`,
    })
  }

  // 4) lock 与 node_modules 漂移
  const drift = diffLock(scan)
  for (const item of drift) pushIssue({ ...item, severity: item.severity ?? 'warn' })
  if (scan.lock?.parsed === false && scan.lock?.kind !== 'none') {
    pushIssue({
      kind: 'lock-unparsed',
      severity: 'info',
      file: scan.lock.file,
      message: `${scan.lock.file} 存在但本实现不解析它，lock 一致性检查被跳过。`,
    })
  }

  issues.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || String(a.kind).localeCompare(String(b.kind)))

  const counts = { error: 0, warn: 0, info: 0 }
  for (const issue of issues) counts[issue.severity] = (counts[issue.severity] ?? 0) + 1

  return {
    action: 'conflicts',
    ok: true,
    verdict: counts.error > 0 ? 'error' : counts.warn > 0 ? 'warn' : 'ok',
    counts,
    issues,
    unevaluated: issues.filter((issue) => issue.kind === 'peer-unevaluated').length,
    optionalMissing: issues.filter((issue) => issue.kind === 'peer-optional-missing').length,
    summary: counts.error > 0
      ? `发现 ${counts.error} 个错误级冲突（另有 ${counts.warn} 个警告、${counts.info} 条信息）。`
      : counts.warn > 0
        ? `没有错误级冲突，但有 ${counts.warn} 个警告（另有 ${counts.info} 条信息）。`
        : '没有错误级冲突。',
    notes: scan.notes,
    truncated: scan.truncated,
  }
}

/**
 * 动作：fix-plan —— 只输出可执行建议，不执行任何命令、不改任何文件。
 * @param {object} scan 扫描结果
 * @param {Array<object>} edges 依赖边
 * @returns {object} 结果
 */
export function actionFixPlan(scan, edges, peerIndex = new Map()) {
  const detected = scan.packageManager?.name
  const manager = detected === 'pnpm' || detected === 'yarn' || detected === 'bun' ? detected : 'npm'
  const managerNote = scan.packageManager?.lockfile
    ? ''
    : '没找到 lock 文件，命令按 npm 给；用 pnpm/yarn/bun 请把 npm 换成对应前缀。'
  const items = []
  const skipped = []

  // 重复副本
  const dupes = actionDupes(scan, edges)
  for (const group of dupes.groups) {
    if (group.sameVersion) {
      items.push({
        priority: 3,
        kind: 'dedupe-same-version',
        target: group.name,
        commands: ['npm ls ' + group.name, `${manager} dedupe`],
        why: `${group.name} 同一版本装了两份（${group.copies.length} 份，可回收约 ${group.wastedHuman}）。同版本重复是提升不全造成的，dedupe 能合并。`,
        risk: 'low',
      })
      continue
    }
    if (group.reconcilable.reconcilable) {
      items.push({
        priority: 2,
        kind: 'dedupe-multi-version',
        target: group.name,
        commands: ['npm ls ' + group.name, `${manager} install ${group.name}@${group.reconcilable.version}`, `${manager} dedupe`],
        why: `${group.name} 装了 ${group.versions.join(' / ')}，但这些区间能被 ${group.reconcilable.version} 同时满足；先升到该版本再 dedupe。`,
        risk: 'medium',
      })
      continue
    }
    items.push({
      priority: 2,
      kind: 'override',
      target: group.name,
      commands: ['npm ls ' + group.name],
      edit: { field: 'overrides', packageJson: { overrides: { [group.name]: `${group.versions.at(-1)}` } } },
      why: `${group.name} 的多个版本区间没有交集（${group.reconcilable.reason}）；要么接受两份，要么在 package.json 的 overrides 里强制一个版本（会改变依赖方的实际运行版本，有回归风险）。`,
      risk: 'high',
    })
  }

  // 冲突
  const conflicts = actionConflicts(scan, edges, peerIndex)
  for (const issue of conflicts.issues) {
    if (issue.kind === 'peer-missing') {
      items.push({
        priority: 1,
        kind: 'install-missing-peer',
        target: issue.peer,
        commands: ['npm ls ' + issue.peer, `${manager} install ${issue.peer}@${issue.required}`],
        why: `${issue.package}@${issue.packageVersion} 要求 peer ${issue.peer}@${issue.required}，树上没有。`,
        risk: 'low',
      })
      continue
    }
    if (issue.kind === 'peer-mismatch') {
      items.push({
        priority: 1,
        kind: 'fix-peer-mismatch',
        target: issue.peer,
        commands: ['npm ls ' + issue.peer, `${manager} install ${issue.peer}@${issue.required}`],
        why: `${issue.package}@${issue.packageVersion} 要求 peer ${issue.peer}@${issue.required}，实际是 ${issue.found?.version}（${issue.found?.path}）。升级前先确认没有别的包钉住低版本。`,
        risk: 'medium',
      })
      continue
    }
    if (issue.kind === 'missing-dependency') {
      items.push({
        priority: 1,
        kind: 'repair-missing-dependency',
        target: issue.dependency,
        commands: ['npm ls ' + issue.dependency, `${manager} install`],
        why: `${issue.package}@${issue.packageVersion} 声明了 ${issue.dependency}@${issue.required} 但解析不到，安装是残缺的。`,
        risk: 'low',
      })
      continue
    }
    if (issue.kind === 'lock-drift') {
      items.push({
        priority: 2,
        kind: 'refresh-lock',
        target: scan.lock?.file ?? 'package-lock.json',
        commands: [`${manager} install`],
        why: issue.message,
        risk: 'low',
      })
      continue
    }
    if (issue.kind === 'lock-unparsed') {
      skipped.push({ kind: issue.kind, reason: issue.message })
    }
  }

  if (items.length === 0 && skipped.length === 0) {
    items.push({
      priority: 9,
      kind: 'nothing-to-do',
      target: null,
      commands: [],
      why: '没有发现重复副本、peer 冲突、缺依赖或 lock 漂移，不需要动作。',
      risk: 'none',
    })
  }

  items.sort((a, b) => a.priority - b.priority || a.kind.localeCompare(b.kind))
  const byRisk = { none: 0, low: 0, medium: 0, high: 0 }
  for (const item of items) byRisk[item.risk] = (byRisk[item.risk] ?? 0) + 1

  return {
    action: 'fix-plan',
    ok: true,
    dryRun: true,
    readOnly: true,
    packageManager: scan.packageManager,
    itemCount: items.length,
    byRisk,
    items,
    skipped,
    summary: items.length === 1 && items[0].kind === 'nothing-to-do'
      ? '无需动作。'
      : `共 ${items.length} 条建议（高风险 ${byRisk.high} 条、中 ${byRisk.medium} 条、低 ${byRisk.low} 条）。本工具只输出建议，不执行任何命令、不改任何文件。`,
    notes: [
      ...scan.notes,
      ...(managerNote ? [managerNote] : []),
      'fix-plan 只打印命令与 package.json 片段，不会执行、不会写盘。',
    ],
    truncated: scan.truncated,
  }
}

/**
 * 生成 peer 缓存键。
 * @param {string} dir 起始目录
 * @param {string} name 包名
 * @returns {string} 键
 */
function resolveKey(dir, name) {
  return `${dir}\u0000${name}`
}

/**
 * 预先解析所有 peer 依赖（conflicts 是同步函数，解析必须先在 async 阶段做完）。
 * @param {object} scan 扫描结果
 * @returns {Promise<Map<string, object>>} 缓存
 */
export async function resolvePeers(scan) {
  const cache = new Map()
  for (const pkg of scan.packages) {
    for (const peerName of Object.keys(pkg.peerDependencies ?? {})) {
      const key = resolveKey(pkg.realPath, peerName)
      if (cache.has(key)) continue
      const resolved = await resolvePackageFrom(pkg.realPath, peerName)
      cache.set(key, resolved
        ? {
            id: relativeId(scan.root, resolved.dir),
            version: typeof resolved.manifest.data?.version === 'string' ? resolved.manifest.data.version : null,
          }
        : null)
    }
  }
  return cache
}

/**
 * 按 realpath 去重：同一个实例被多条逻辑路径引用（pnpm 常态）不算两份副本。
 * @param {object[]} copies 同名副本列表
 * @returns {object[]} 去重后的实例
 */
export function uniqueInstances(copies) {
  const seen = new Map()
  for (const copy of copies) {
    if (!seen.has(copy.realPath)) seen.set(copy.realPath, copy)
  }
  return [...seen.values()]
}

/**
 * lock 与 node_modules 的差异（只覆盖 npm lock）。
 * @param {object} scan 扫描结果
 * @returns {object[]} 漂移项
 */
export function diffLock(scan) {
  const lock = scan.lock
  if (!lock || lock.parsed === false || lock.kind !== 'npm' || !Array.isArray(lock.entries)) return []

  const locked = new Map(lock.entries.map((entry) => [normalizeLockPath(entry.path), entry]))
  const installed = new Map(scan.packages.map((pkg) => [pkg.relDir, pkg]))
  const drift = []

  for (const [path, pkg] of installed) {
    const entry = locked.get(path)
    if (!entry) {
      drift.push({
        kind: 'lock-drift',
        drift: 'installed-not-locked',
        path,
        package: pkg.name,
        installedVersion: pkg.version,
        message: `${path} 在磁盘上（${pkg.name}@${pkg.version}），但 ${lock.file} 里没有这条记录。`,
      })
      continue
    }
    if (entry.version && pkg.version && entry.version !== pkg.version) {
      drift.push({
        kind: 'lock-drift',
        drift: 'version-mismatch',
        path,
        package: pkg.name,
        lockedVersion: entry.version,
        installedVersion: pkg.version,
        message: `${path} 磁盘上是 ${pkg.version}，${lock.file} 记的是 ${entry.version}。`,
      })
    }
  }

  for (const [path, entry] of locked) {
    if (installed.has(path)) continue
    if (entry.link) continue // 链接条目在磁盘上可能表现为符号链接，不做强判定
    drift.push({
      kind: 'lock-drift',
      drift: 'locked-not-installed',
      path,
      package: path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length),
      lockedVersion: entry.version,
      message: `${lock.file} 里记着 ${path}@${entry.version ?? '?'}，但磁盘上没有这个目录。`,
    })
  }

  return drift
}

/**
 * lock 路径归一化（统一用 /，去掉前导 ./）。
 * @param {string} path lock 里的路径
 * @returns {string} 归一化结果
 */
function normalizeLockPath(path) {
  return String(path).replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * 分析的统一入口：扫描 + 建边 + peer 缓存，一次做完全部异步 IO。
 * @param {string} root 项目根
 * @param {object} [options] 选项
 * @returns {Promise<{scan:object, edges:object[], peers:Map<string,object>}>} 分析上下文
 */
export async function analyze(root, options = {}) {
  const scan = await scanProject(root, options)
  const { edges } = await buildEdges(scan)
  const peers = await resolvePeers(scan)
  return { scan, edges, peers }
}

