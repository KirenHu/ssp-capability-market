/**
 * 抑制：让「确认是误报」的规则不报出来，但**抑制本身必须留痕**。
 *
 * 三种来源：
 * 1) 调用参数 `ignoreRules: ['rule-id' | '*']`；
 * 2) Dockerfile 同目录的 `.container-audit-ignore`：每行 `<rule|*> [行号]`，`#` 注释；
 * 3) Dockerfile 内联注释：
 *      # container-audit-ignore <rules>            作用于下一条指令
 *      # container-audit-ignore-next-line <rules>  同上（显式写法）
 *      RUN x # container-audit-ignore <rules>      作用于同一行
 */

import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 忽略清单文件名。 */
export const IGNORE_FILE_NAME = '.container-audit-ignore'

/** 指令行尾的内联标记。 */
const TRAILING_RE = /#\s*container-audit-ignore\s+(.+)$/i

/** 整行注释里的标记。 */
const COMMENT_RE = /^\s*#\s*container-audit-ignore(?:-next-line)?\s+(.+)$/i

/**
 * 拆规则列表。
 * @param {string} raw 文本
 * @returns {string[]} 规则 id
 */
function splitRules(raw) {
  return String(raw).split(/[,\s]+/).map((item) => item.trim()).filter(Boolean)
}

/**
 * 解析忽略清单。
 * @param {string} text 内容
 * @returns {{entries:Array<object>,errors:Array<object>}} 解析结果
 */
export function parseIgnoreFile(text) {
  const entries = []
  const errors = []
  const lines = String(text ?? '').split('\n')
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index].trim()
    if (raw === '' || raw.startsWith('#')) continue
    const [rule, linePart, ...rest] = raw.split(/\s+/)
    if (rule !== '*' && !/^[a-z0-9-]+$/i.test(rule)) {
      errors.push({ line: index + 1, reason: `规则 id 不合法：${rule}`, raw })
      continue
    }
    if (rest.length > 0) {
      errors.push({ line: index + 1, reason: `多余内容：${rest.join(' ')}`, raw })
      continue
    }
    let line = null
    if (linePart !== undefined) {
      const number = Number(linePart)
      if (!Number.isInteger(number) || number < 1) {
        errors.push({ line: index + 1, reason: `行号不合法：${linePart}`, raw })
        continue
      }
      line = number
    }
    entries.push({ rule, line, raw, source: `file:${IGNORE_FILE_NAME}:${index + 1}` })
  }
  return { entries, errors }
}

/**
 * 读 Dockerfile 同目录的忽略清单（不存在返回 null）。
 * @param {string} dockerfilePath Dockerfile 路径
 * @returns {Promise<{path:string,text:string}|null>} 清单
 */
export async function readIgnoreFile(dockerfilePath) {
  const file = join(dirname(dockerfilePath), IGNORE_FILE_NAME)
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > 128 * 1024) return null
    return { path: file, text: await readFile(file, 'utf8') }
  } catch {
    return null
  }
}

/**
 * 解析 Dockerfile 里的内联抑制指令 → 行号 → 规则集合。
 * @param {string} text Dockerfile 内容
 * @returns {{byLine:Map<number,object>,errors:Array<object>}} 结果
 */
export function parseInlineDirectives(text) {
  const byLine = new Map()
  const errors = []
  const lines = String(text ?? '').split('\n')
  let pendingNext = null
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const comment = COMMENT_RE.exec(line)
    if (comment) {
      const rules = splitRules(comment[1])
      if (rules.length === 0) {
        errors.push({ line: index + 1, reason: '内联抑制没写规则 id' })
        continue
      }
      // 注释行：作用于下一条指令（这里用下一个非空、非注释行的行号）
      let target = index + 2
      while (target <= lines.length && (lines[target - 1]?.trim() === '' || lines[target - 1]?.trim().startsWith('#'))) target += 1
      merge(byLine, target, rules, index + 1, line.trim())
      pendingNext = null
      continue
    }
    const trailing = TRAILING_RE.exec(line)
    if (trailing) {
      const rules = splitRules(trailing[1])
      if (rules.length > 0) merge(byLine, index + 1, rules, index + 1, line.trim())
    }
  }
  void pendingNext
  return { byLine, errors }
}

/**
 * 把规则并到某一行。
 * @param {Map<number,object>} byLine 映射
 * @param {number} target 目标行
 * @param {string[]} rules 规则
 * @param {number} directiveLine 指令所在行
 * @param {string} raw 原文
 * @returns {void}
 */
function merge(byLine, target, rules, directiveLine, raw) {
  const record = byLine.get(target) ?? { rules: new Set(), raws: [], directiveLine }
  for (const rule of rules) record.rules.add(rule)
  record.raws.push(raw)
  byLine.set(target, record)
}

/**
 * 判断一条发现是否被抑制（参数 > 文件清单 > 内联，先命中先返回）。
 * @param {{rule:string,line:number}} finding 发现
 * @param {{paramRules?:string[],fileEntries?:Array<object>,inline?:Map<number,object>}} config 抑制配置
 * @returns {{suppressed:boolean,source:string|null,reason:string|null}} 结论
 */
export function suppressionOf(finding, config = {}) {
  const paramRules = config.paramRules ?? []
  if (paramRules.includes('*') || paramRules.includes(finding.rule)) {
    return { suppressed: true, source: 'param', reason: `调用参数 ignoreRules 抑制了 ${finding.rule}` }
  }
  for (const entry of config.fileEntries ?? []) {
    if (entry.rule !== '*' && entry.rule !== finding.rule) continue
    if (entry.line !== null && entry.line !== undefined && entry.line !== finding.line) continue
    return { suppressed: true, source: entry.source, reason: entry.raw }
  }
  const inline = config.inline?.get(finding.line)
  if (inline && (inline.rules.has('*') || inline.rules.has(finding.rule))) {
    return { suppressed: true, source: `inline:${inline.directiveLine}`, reason: inline.raws.join(' ') }
  }
  return { suppressed: false, source: null, reason: null }
}
