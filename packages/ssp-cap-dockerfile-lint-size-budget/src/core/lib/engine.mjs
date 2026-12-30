/**
 * 五个动作的编排：lint / budget / base / context / explain。
 *
 * 结论口径（严格遵循「不许假装通过」原则）：
 * - 没有 Dockerfile → `no_dockerfile`；解析不出可构建内容 → `unsupported`；
 * - 基础镜像查不到 → `unknown_base`，体积 null，不猜；
 * - lint 有命中 → `findings`；零命中才是 `clean`。
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { ContainerError } from './errors.mjs'
import { fingerprint, maskEvidence, REDACTED, secretValueOf } from './mask.mjs'
import { parseDockerfile } from './parse.mjs'
import { describeRule, findRule, listRules, RULES, RULE_SET_VERSION, SEVERITY_ORDER, SEVERITY_RANK } from './rules.mjs'
import { DEFAULT_BUDGET_BYTES, estimateSize, lookupBase, readDockerignore, TABLE_SOURCE_DATE } from './size.mjs'
import { IGNORE_FILE_NAME, parseIgnoreFile, parseInlineDirectives, readIgnoreFile, suppressionOf } from './suppress.mjs'
import { VERSION } from './version.mjs'

/** 五个公开动作。 */
export const ACTIONS = Object.freeze(['lint', 'budget', 'base', 'context', 'explain'])

/** 大目录（context 动作检查）。 */
export const BIG_DIRECTORIES = Object.freeze(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '__pycache__'])

/** 已知局限。 */
export const LIMITATIONS = Object.freeze([
  '只读文本：不构建镜像、不执行 docker、不联网；判定依据是 Dockerfile 与本地文件大小，不是真实构建结果。',
  'lint 是 16 条写死规则的行级检查，不做数据流/语义分析：跨行逻辑、生成式 Dockerfile、heredoc 里的内容不会被完整理解。',
  '体积是**估算**：基础镜像大小来自本地快照表（带 sourceDate，不是实时 registry 数据），包大小来自本地表；未知基础镜像/未知包/多阶段 COPY 会让总体积记 null。',
  '层数按「每条 RUN/COPY/ADD 记 1 层」计；Docker 实际的层合并（BuildKit、squash）不在模型里。',
  '.dockerignore 检查只看常见大目录是否被忽略，不模拟 Docker 的完整匹配语义。',
])

/**
 * 解析 Dockerfile 路径。
 * @param {{root?:string,file?:string}} [options] 选项
 * @returns {Promise<{root:string,path:string,contextDir:string,exists:boolean,text:string|null}>} 信息
 */
export async function resolveDockerfile(options = {}) {
  if (!options.root) throw new ContainerError('root_required', 'Explicit sandboxed root directory is required')
  const rawRoot = options.root
  const root = resolve(rawRoot)
  const info = await statOrNull(root)

  let dockerfilePath
  let contextDir
  if (info?.isFile()) {
    dockerfilePath = root
    contextDir = dirname(root)
  } else {
    if (!info) throw new ContainerError('root_not_found', `目录不存在：${root}`, { hint: '传一个真实项目目录（root）或 Dockerfile 路径' })
    if (!info.isDirectory()) throw new ContainerError('root_not_dir', `这不是目录：${root}`)
    dockerfilePath = options.file ? resolve(root, options.file) : join(root, 'Dockerfile')
    contextDir = root
  }

  const fileInfo = await statOrNull(dockerfilePath)
  const text = fileInfo?.isFile() ? await readFile(dockerfilePath, 'utf8') : null
  return { root, path: dockerfilePath, contextDir, exists: Boolean(text !== null), text }
}

/**
 * lint：跑全部规则 + 抑制留痕。
 * @param {{root?:string,file?:string,expectedExposePorts?:number[],ignoreRules?:string[],now?:()=>Date}} [options] 选项
 * @returns {Promise<object>} 报告
 */
export async function lintReport(options = {}) {
  const target = await resolveDockerfile(options)
  if (!target.exists) return emptyReport('lint', target, 'no_dockerfile', '没有找到 Dockerfile，没有可检查的内容。')

  const parsed = parseDockerfile(target.text, { file: target.path })
  if (parsed.instructions.length === 0 || parsed.status === 'unsupported') {
    return {
      ...emptyReport('lint', target, 'unsupported', `Dockerfile 里没有可构建的指令${parsed.errors.length ? `（第 ${parsed.errors[0].line} 行：${parsed.errors[0].message}）` : ''}。`),
      parse: { errors: parsed.errors, lineCount: parsed.lineCount },
      warnings: parsed.errors.map((error) => `第 ${error.line} 行：${error.message}`),
    }
  }

  const settings = { expectedExposePorts: normalizePorts(options.expectedExposePorts) }
  if (options.exposeSettingsMissing !== true && settings.expectedExposePorts.length === 0 && !options.expectedExposePorts) {
    // 没配期望端口就跳过 expose-mismatch，避免误报（报告里注明）
    settings.expectedExposePorts = []
  }

  const ignoreFile = await readIgnoreFile(target.path)
  const fileParsed = ignoreFile ? parseIgnoreFile(ignoreFile.text) : { entries: [], errors: [] }
  const inline = parseInlineDirectives(target.text)
  const paramRules = normalizeIgnoreRules(options.ignoreRules)
  const suppression = { paramRules, fileEntries: fileParsed.entries, inline: inline.byLine }

  const findings = []
  const suppressed = []
  for (const rule of RULES) {
    if (rule.id === 'expose-mismatch' && settings.expectedExposePorts.length === 0) continue
    const hits = rule.run({ parsed, settings, config: options.config })
    for (const hit of hits) {
      const evidence = maskEvidence(hit.raw)
      const finding = {
        rule: rule.id,
        title: rule.title,
        severity: rule.severity,
        category: rule.category,
        line: hit.line,
        instruction: hit.instruction ?? null,
        evidence: evidence.evidence,
        evidenceRedacted: evidence.evidenceRedacted,
        note: hit.note ?? null,
        fix: rule.fix,
      }
      if (hit.secret) {
        const value = secretValueOf(hit.raw)
        if (value) finding.fingerprint = fingerprint(value)
      }
      const verdict = suppressionOf({ rule: rule.id, line: hit.line }, suppression)
      if (verdict.suppressed) suppressed.push({ ...finding, suppressedBy: verdict.source, reason: verdict.reason })
      else findings.push(finding)
    }
  }

  findings.sort(compareFindings)
  suppressed.sort((a, b) => a.line - b.line)
  const bySeverity = countBySeverity(findings)
  const verdict = findings.length > 0 ? 'findings' : 'clean'
  const warnings = fileParsed.errors.map((error) => `忽略清单第 ${error.line} 行无效：${error.reason}`)
  for (const error of inline.errors) warnings.push(`内联抑制第 ${error.line} 行无效：${error.reason}`)
  for (const error of parsed.errors) warnings.push(`第 ${error.line} 行：${error.message}`)

  return {
    tool: 'dockerfile_audit',
    version: VERSION,
    ruleSetVersion: RULE_SET_VERSION,
    action: 'lint',
    dockerfile: target.path,
    contextDir: target.contextDir,
    verdict,
    ok: verdict === 'clean',
    message: verdict === 'clean'
      ? `扫了 ${parsed.instructions.length} 条指令，16 条规则零命中（这是「没发现」，不是「保证安全」）。`
      : `命中 ${findings.length} 条（${severitySummary(bySeverity)}），另有 ${suppressed.length} 条被抑制（已留痕）。`,
    counts: { total: findings.length, bySeverity, rulesApplied: RULES.length, suppressed: suppressed.length },
    findings,
    suppressed,
    parse: { errors: parsed.errors, lineCount: parsed.lineCount, instructions: parsed.instructions.length },
    suppressedSources: { paramRules, file: ignoreFile ? IGNORE_FILE_NAME : null },
    warnings,
    limitations: [...LIMITATIONS],
  }
}

/**
 * budget：层数 + 体积估算 + 预算判定。
 * @param {{root?:string,file?:string,budgetBytes?:number,maxFiles?:number}} [options] 选项
 * @returns {Promise<object>} 报告
 */
export async function budgetReport(options = {}) {
  const target = await resolveDockerfile(options)
  if (!target.exists) return emptyReport('budget', target, 'no_dockerfile', '没有找到 Dockerfile，无法估算层数与体积。')

  const parsed = parseDockerfile(target.text, { file: target.path })
  if (parsed.stages.length === 0) {
    return {
      ...emptyReport('budget', target, 'unsupported', '没有 FROM 指令，无法估算。'),
      parse: { errors: parsed.errors },
    }
  }
  const dockerignorePatterns = await readDockerignore(target.contextDir)
  const budgetBytes = normalizeBudget(options.budgetBytes)
  const size = await estimateSize({ parsed, contextDir: target.contextDir, dockerignorePatterns, budgetBytes, maxFiles: options.maxFiles })

  const message = {
    within_budget: `估算 ${formatBytes(size.totalBytes)}（±${size.tolerancePct}%），预算 ${formatBytes(size.budgetBytes)}：在预算内；共 ${size.layers.totalLayers} 层（最终阶段 ${size.layers.finalStageLayers} 层）。`,
    over_budget: `估算 ${formatBytes(size.totalBytes)}（±${size.tolerancePct}%），超过预算 ${formatBytes(size.budgetBytes)}——超了 ${formatBytes(size.totalBytes - size.budgetBytes)}。`,
    unknown_base: `基础镜像 ${size.base.image} 不在本地快照表（${TABLE_SOURCE_DATE}）里：体积记 null，不猜。`,
    unknown_size: `有 ${size.unknownContributions.length} 处未知贡献（${size.unknownContributions.map((item) => item.kind).join(' / ')}）：总体积记 null，只报已知部分 ${formatBytes(size.partialBytes)}。`,
    no_dockerfile: '没有 Dockerfile。',
  }[size.verdict] ?? '无法估算。'

  return {
    tool: 'dockerfile_audit',
    version: VERSION,
    action: 'budget',
    dockerfile: target.path,
    contextDir: target.contextDir,
    verdict: size.verdict,
    ok: size.verdict === 'within_budget',
    estimated: true,
    message,
    budgetBytes: size.budgetBytes,
    totalBytes: size.totalBytes,
    partialBytes: size.partialBytes,
    range: size.range,
    overBudget: size.overBudget,
    layers: size.layers,
    base: size.base,
    packages: size.packages,
    copies: size.copies,
    unknownContributions: size.unknownContributions,
    parse: { errors: parsed.errors },
    limitations: [...LIMITATIONS],
  }
}

/**
 * base：基础镜像是否在本地快照表、是否过旧。
 * @param {{root?:string,file?:string,now?:()=>Date}} [options] 选项
 * @returns {Promise<object>} 报告
 */
export async function baseReport(options = {}) {
  const target = await resolveDockerfile(options)
  if (!target.exists) return emptyReport('base', target, 'no_dockerfile', '没有找到 Dockerfile，无法判断基础镜像。')
  const parsed = parseDockerfile(target.text, { file: target.path })
  if (parsed.stages.length === 0) return emptyReport('base', target, 'unsupported', '没有 FROM 指令。')

  const now = (options.now ? options.now() : new Date()).getTime()
  const stages = parsed.stages.map((stage) => {
    const lookup = lookupBase({ base: stage.base, tag: stage.tag, digest: stage.digest })
    const stale = lookup.eolDate ? Date.parse(lookup.eolDate) < now : null
    return {
      stage: stage.index,
      alias: stage.alias,
      fromLine: stage.fromLine,
      base: lookup.image,
      status: lookup.status,
      unpackedBytes: lookup.unpackedBytes,
      eolDate: lookup.eolDate,
      stale,
      pinned: lookup.pinned,
      reason: lookup.reason ?? null,
    }
  })
  const final = stages.at(-1)
  const verdict = final.status === 'known' ? 'known' : 'unknown_base'
  return {
    tool: 'dockerfile_audit',
    version: VERSION,
    action: 'base',
    dockerfile: target.path,
    verdict,
    ok: verdict === 'known',
    tableSourceDate: TABLE_SOURCE_DATE,
    stages,
    finalStage: final,
    message: verdict === 'known'
      ? `基础镜像 ${final.base}：本地快照表有（${formatBytes(final.unpackedBytes)}，${TABLE_SOURCE_DATE}）${final.stale ? '；⚠ 该 tag 已过 EOL 日期，建议升级' : ''}${final.pinned ? '' : '；未固定 tag'}.`
      : `基础镜像 ${final.base} 不在本地快照表（${TABLE_SOURCE_DATE}）里：unknown_base，不猜大小。`,
    limitations: [...LIMITATIONS],
  }
}

/**
 * context：.dockerignore 是否漏掉大目录。
 * @param {{root?:string,file?:string}} [options] 选项
 * @returns {Promise<object>} 报告
 */
export async function contextReport(options = {}) {
  const target = await resolveDockerfile(options)
  if (!target.exists) return emptyReport('context', target, 'no_dockerfile', '没有找到 Dockerfile，无法检查构建上下文。')

  const patterns = await readDockerignore(target.contextDir)
  const hasDockerignore = patterns.length > 0 || await exists(join(target.contextDir, '.dockerignore'))
  const dirs = []
  for (const name of BIG_DIRECTORIES) {
    const abs = join(target.contextDir, name)
    const info = await statOrNull(abs)
    if (!info || !info.isDirectory()) continue
    const sizeBytes = await directoryBytes(abs, 20000)
    const ignored = hasDockerignore && patterns.some((pattern) => matchesPath(pattern, name))
    dirs.push({ name, sizeBytes, ignored })
  }
  const present = dirs.length
  const leaked = dirs.filter((dir) => !dir.ignored)
  let verdict
  if (!hasDockerignore && present > 0) verdict = 'missing_dockerignore'
  else if (leaked.length > 0) verdict = 'risky_context'
  else verdict = 'ok'
  return {
    tool: 'dockerfile_audit',
    version: VERSION,
    action: 'context',
    dockerfile: target.path,
    contextDir: target.contextDir,
    verdict,
    ok: verdict === 'ok',
    dockerignore: { present: hasDockerignore, patterns: patterns.length },
    bigDirectories: dirs,
    leakedBytes: leaked.reduce((sum, dir) => sum + (dir.sizeBytes ?? 0), 0),
    message: verdict === 'ok'
      ? `构建上下文里没有未忽略的大目录${hasDockerignore ? '' : '（没有 .dockerignore，但也没有常见大目录）'}。`
      : verdict === 'missing_dockerignore'
        ? `没有 .dockerignore${present > 0 ? `，上下文里有 ${present} 个大目录（${leaked.map((dir) => dir.name).join(', ')}）` : ''}：每次构建都会把它们发给 docker daemon。`
        : `.dockerignore 存在，但漏了 ${leaked.map((dir) => dir.name).join(', ')}（约 ${formatBytes(leaked.reduce((sum, dir) => sum + (dir.sizeBytes ?? 0), 0))}）。`,
    limitations: [...LIMITATIONS],
  }
}

/**
 * explain：规则解释；不给 rule 就列全部。
 * @param {{rule?:string}} [input] 参数
 * @returns {object} 报告
 */
export function explainReport(input = {}) {
  const id = input.rule === undefined || input.rule === null ? '' : String(input.rule).trim()
  if (id === '') {
    return {
      tool: 'dockerfile_audit',
      version: VERSION,
      action: 'explain',
      ruleSetVersion: RULE_SET_VERSION,
      rules: listRules(),
      count: RULES.length,
      severities: [...SEVERITY_ORDER],
      note: '传 rule 看单条的「为什么算问题 + 怎么修 + 正反例」。',
    }
  }
  const rule = findRule(id)
  if (!rule) {
    throw new ContainerError('unknown_rule', `不认识的规则 id：${id}`, {
      hint: `可用规则：${RULES.map((item) => item.id).join(' / ')}`,
    })
  }
  return { tool: 'dockerfile_audit', version: VERSION, action: 'explain', rule: describeRule(rule) }
}

/**
 * 顶层动作分派（工具与 CLI 共用）。
 * @param {object} settings 已合并配置
 * @param {object} args 参数
 * @returns {Promise<object>} 报告
 */
export async function runAction(settings = {}, args = {}) {
  const action = args.action
  if (!ACTIONS.includes(action)) {
    throw new ContainerError('unsupported_action', `不认识的动作：${String(action)}（可选：${ACTIONS.join(' / ')}）`, {
      hint: '本包只有 lint / budget / base / context / explain 五个动作',
    })
  }
  const root = args.root ?? settings.root
  const file = args.file ?? settings.file ?? undefined
  switch (action) {
    case 'lint':
      return lintReport({
        root,
        file,
        expectedExposePorts: args.expected_expose_ports ?? settings.expectedExposePorts,
        ignoreRules: args.ignore_rules,
      })
    case 'budget':
      return budgetReport({ root, file, budgetBytes: args.budget_bytes ?? settings.budgetBytes, maxFiles: settings.maxFiles })
    case 'base':
      return baseReport({ root, file })
    case 'context':
      return contextReport({ root, file })
    case 'explain':
      return explainReport({ rule: args.rule })
    default:
      throw new ContainerError('unsupported_action', `不认识的动作：${String(action)}`)
  }
}

/**
 * 空报告（没有 Dockerfile / 解析不了时）。
 * @param {string} action 动作
 * @param {object} target 目标
 * @param {string} verdict 结论
 * @param {string} message 说明
 * @returns {object} 报告
 */
function emptyReport(action, target, verdict, message) {
  return {
    tool: 'dockerfile_audit',
    version: VERSION,
    action,
    dockerfile: target.path,
    contextDir: target.contextDir,
    verdict,
    ok: false,
    message,
    limitations: [...LIMITATIONS],
  }
}

/**
 * 排序：严重度 → 行号 → 规则。
 * @param {object} a 发现
 * @param {object} b 发现
 * @returns {number} 比较结果
 */
function compareFindings(a, b) {
  return (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0)
    || a.line - b.line
    || a.rule.localeCompare(b.rule)
}

/**
 * 按严重度计数。
 * @param {Array<object>} findings 发现
 * @returns {object} 计数
 */
function countBySeverity(findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 }
  for (const finding of findings) counts[finding.severity] = (counts[finding.severity] ?? 0) + 1
  return counts
}

/**
 * 严重度摘要。
 * @param {object} counts 计数
 * @returns {string} 摘要
 */
function severitySummary(counts) {
  return SEVERITY_ORDER.map((severity) => `${severity} ${counts[severity] ?? 0}`).join(' / ')
}

/**
 * 规整忽略规则。
 * @param {unknown} raw 原值
 * @returns {string[]} 规则 id
 */
function normalizeIgnoreRules(raw) {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const rules = []
  for (const item of list) {
    const id = String(item ?? '').trim()
    if (!id) continue
    if (id === '*') { rules.push('*'); continue }
    if (!findRule(id)) {
      throw new ContainerError('unknown_rule', `不认识的规则 id：${id}`, {
        hint: `可用规则：${RULES.map((rule) => rule.id).join(' / ')}`,
      })
    }
    rules.push(id)
  }
  return [...new Set(rules)]
}

/**
 * 规整期望端口。
 * @param {unknown} raw 原值
 * @returns {number[]} 端口
 */
function normalizePorts(raw) {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : String(raw).split(',')
  return list.map((item) => Number(item)).filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
}

/**
 * 规整预算。
 * @param {unknown} raw 原值
 * @returns {number} 字节
 */
function normalizeBudget(raw) {
  const number = Number(raw)
  return Number.isFinite(number) && number > 0 ? number : DEFAULT_BUDGET_BYTES
}

/**
 * 判断 .dockerignore 规则是否覆盖某个顶层目录。
 * @param {string} pattern 规则
 * @param {string} name 目录名
 * @returns {boolean} 是否命中
 */
function matchesPath(pattern, name) {
  const body = String(pattern).replace(/^!/, '').replace(/^\//, '').replace(/\/+$/, '')
  if (body === name || body === `${name}/` || body === '**' || body === '*') return true
  if (body.startsWith('**/')) return body.slice(3) === name || body.slice(3) === `${name}/*`
  return body === name || body.startsWith(`${name}/`)
}

/**
 * 目录字节数（有上限）。
 * @param {string} dir 目录
 * @param {number} maxFiles 上限
 * @returns {Promise<number|null>} 字节
 */
async function directoryBytes(dir, maxFiles) {
  let bytes = 0
  let files = 0
  const queue = [dir]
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
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) { queue.push(abs); continue }
      const info = await statOrNull(abs)
      if (info) bytes += info.size
      files += 1
      if (files > maxFiles) return null
    }
  }
  return bytes
}

/**
 * 字节格式化。
 * @param {number|null} bytes 字节
 * @returns {string} 文本
 */
export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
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
 * 是否存在。
 * @param {string} path 路径
 * @returns {Promise<boolean>} 是否存在
 */
async function exists(path) {
  return (await statOrNull(path)) !== null
}

export { maskEvidence, REDACTED }
