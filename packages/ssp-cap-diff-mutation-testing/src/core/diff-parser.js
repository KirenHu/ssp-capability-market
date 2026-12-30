/**
 * Git Diff 精准行号解析器。
 *
 * 核心价值：
 * - 解析 `git diff -U0`（或任意上下文统一 diff）并提取每个文件精确的 1-based 新增/修改行号
 * - 自动过滤测试文件、非代码文件、空行与纯注释行（支持 JS/TS 块注释与 Python 多行文档字符串）
 * - 让变异测试只瞄准本次变更的几行/几十行，把传统 30 分钟全量变异压缩到数秒级
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { execFileSafe } from './exec.js'

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'])
const PY_EXTENSIONS = new Set(['.py'])

export function detectLanguage(filePath) {
  const ext = extname(filePath).toLowerCase()
  if (JS_EXTENSIONS.has(ext)) {
    return ext.startsWith('.t') || ext === '.mts' || ext === '.cts' ? 'typescript' : 'javascript'
  }
  if (PY_EXTENSIONS.has(ext)) return 'python'
  return null
}

export function isSupportedSourceFile(filePath) {
  return detectLanguage(filePath) !== null
}

/**
 * 判断路径是否为测试文件。
 * 变异测试默认跳过测试文件（只变异生产代码），而 AI Slop 审计则会同时扫描测试文件与生产代码。
 */
export function isTestFile(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/')
  if (/(^|\/)(test|tests|spec|specs|__tests__|__mocks__)\//i.test(normalized)) {
    return true
  }
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(normalized)) {
    return true
  }
  if (/(^|\/)test_[^/]+\.py$/i.test(normalized) || /_test\.py$/i.test(normalized)) {
    return true
  }
  return false
}

function unquoteGitPath(raw) {
  let s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  // 去掉可选的时间戳后缀（如 `b/foo.js\t2026-...`）
  const tabIdx = s.indexOf('\t')
  if (tabIdx >= 0) s = s.slice(0, tabIdx)
  if (s.startsWith('b/') || s.startsWith('a/')) {
    s = s.slice(2)
  }
  return s.replace(/\\/g, '/')
}

/**
 * 解析标准 Unified Diff 文本，返回每个变更文件的精确新增/修改行号集合。
 *
 * @param {string} diffText
 * @param {object} [options]
 * @param {boolean} [options.includeTests=false] 是否保留测试文件
 * @param {boolean} [options.onlySupported=false] 是否仅保留 JS/TS/Python 源码文件
 * @returns {Array<{ relPath: string, language: string|null, isTest: boolean, changedLines: number[], hunks: Array<{ start: number, count: number }> }>}
 */
export function parseUnifiedDiff(diffText, options = {}) {
  const { includeTests = false, onlySupported = false } = options
  if (typeof diffText !== 'string' || !diffText.trim()) return []

  const lines = diffText.split(/\r?\n/)
  const fileMap = new Map()
  let currentFile = null
  let inHunk = false
  let currentNewLine = 0

  const ensureEntry = (relPath) => {
    let entry = fileMap.get(relPath)
    if (!entry) {
      entry = {
        relPath,
        language: detectLanguage(relPath),
        isTest: isTestFile(relPath),
        changedLineSet: new Set(),
        hunks: [],
      }
      fileMap.set(relPath, entry)
    }
    return entry
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]

    if (line.startsWith('diff --git ')) {
      currentFile = null
      inHunk = false
      continue
    }

    if (line.startsWith('+++ ')) {
      inHunk = false
      const target = line.slice(4).trim()
      if (target === '/dev/null') {
        currentFile = null
        continue
      }
      const relPath = unquoteGitPath(target)
      currentFile = ensureEntry(relPath)
      continue
    }

    if (line.startsWith('--- ')) {
      continue
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (hunkMatch && currentFile) {
      const start = Number.parseInt(hunkMatch[1], 10)
      const count = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10)
      currentNewLine = start
      inHunk = count > 0
      if (count > 0) {
        currentFile.hunks.push({ start, count })
      }
      continue
    }

    if (!inHunk || !currentFile) continue

    if (line.startsWith('+')) {
      currentFile.changedLineSet.add(currentNewLine)
      currentNewLine += 1
    } else if (line.startsWith('-')) {
      // 删除行不递增新文件行号
    } else if (line.startsWith(' ')) {
      currentNewLine += 1
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    } else {
      inHunk = false
    }
  }

  const results = []
  for (const entry of fileMap.values()) {
    if (!includeTests && entry.isTest) continue
    if (onlySupported && !entry.language) continue
    const changedLines = Array.from(entry.changedLineSet).sort((a, b) => a - b)
    if (changedLines.length === 0) continue
    results.push({
      relPath: entry.relPath,
      language: entry.language,
      isTest: entry.isTest,
      changedLines,
      hunks: entry.hunks,
    })
  }

  return results
}

/**
 * 过滤掉源码中的空行和纯注释行（精确跟踪 JS/TS 块注释与 Python 三引号块注释/文档字符串）。
 *
 * @param {string} source 文件完整源码
 * @param {number[]|null} candidateLines 1-based 行号数组；为 null 时扫描全文件
 * @param {string} language 'javascript' | 'typescript' | 'python'
 * @returns {number[]} 仅包含可执行代码的行号数组（升序）
 */
export function filterExecutableChangedLines(source, candidateLines, language) {
  const lines = String(source || '').split(/\r?\n/)
  const candidateSet = Array.isArray(candidateLines) ? new Set(candidateLines) : null
  const executable = []

  if (language === 'python') {
    let inTriple = null // '"""' | "'''" | null
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNo = idx + 1
      const raw = lines[idx]
      const trimmed = raw.trim()

      if (inTriple) {
        const closeIdx = raw.indexOf(inTriple)
        if (closeIdx >= 0) {
          const rest = raw.slice(closeIdx + 3).trim()
          inTriple = null
          if (rest && !rest.startsWith('#') && (!candidateSet || candidateSet.has(lineNo))) {
            executable.push(lineNo)
          }
        }
        continue
      }

      if (!trimmed || trimmed.startsWith('#')) continue

      // 独立三引号 docstring 起始行（例如 """Module docstring"""）
      if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
        const delim = trimmed.slice(0, 3)
        const secondIdx = trimmed.indexOf(delim, 3)
        if (secondIdx < 0) {
          inTriple = delim
        }
        continue
      }

      if (!candidateSet || candidateSet.has(lineNo)) {
        executable.push(lineNo)
      }
    }
    return executable
  }

  // JS / TS 块注释与行注释跟踪
  let inBlockComment = false
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1
    const raw = lines[idx]
    let hasCode = false
    let i = 0
    let inString = null

    while (i < raw.length) {
      const ch = raw[i]
      const next = raw[i + 1]

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          i += 2
          continue
        }
        i += 1
        continue
      }

      if (inString) {
        hasCode = true
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === inString) {
          inString = null
        }
        i += 1
        continue
      }

      if (ch === '/' && next === '/') {
        break
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true
        i += 2
        continue
      }
      if (ch === '\'' || ch === '"' || ch === '`') {
        inString = ch
        hasCode = true
        i += 1
        continue
      }
      if (!/\s/.test(ch)) {
        hasCode = true
      }
      i += 1
    }

    if (hasCode && (!candidateSet || candidateSet.has(lineNo))) {
      executable.push(lineNo)
    }
  }

  return executable
}

async function runGit(cwd, args) {
  return execFileSafe('git', args, { cwd, timeoutMs: 15_000 })
}

function normalizeRelPath(cwd, filePath) {
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath)
  const rel = relative(cwd, abs).replace(/\\/g, '/')
  return { absPath: abs, relPath: rel }
}

/**
 * 收集待变异或待审计的变更文件与精确可执行行号。
 *
 * 支持三种来源：
 * 1. 显式传入的 `diff` 文本
 * 2. 显式传入的 `files` 路径列表（可为路径字符串或 `{ file, lines }` 对象）
 * 3. 自动执行 `git diff -U0`（支持 `--staged`、`--base <ref>` 及未跟踪新文件）
 */
export async function collectChangedLines(options = {}) {
  const {
    cwd = process.cwd(),
    diff = null,
    baseRef = null,
    staged = false,
    files = null,
    includeTests = false,
    includeUntracked = true,
    onlySupported = true,
  } = options

  const resolvedCwd = resolve(cwd)
  const collected = []
  let sourceType = 'git'
  let rawDiff = ''

  if (typeof diff === 'string' && diff.trim()) {
    sourceType = 'diff'
    rawDiff = diff
    const parsed = parseUnifiedDiff(diff, { includeTests, onlySupported })
    for (const item of parsed) {
      const absPath = resolve(resolvedCwd, item.relPath)
      const exists = existsSync(absPath)
      const content = exists ? readFileSync(absPath, 'utf8') : ''
      const executableLines = exists && item.language
        ? filterExecutableChangedLines(content, item.changedLines, item.language)
        : item.changedLines
      collected.push({
        relPath: item.relPath,
        absPath,
        language: item.language,
        isTest: item.isTest,
        changedLines: item.changedLines,
        executableLines,
        content,
      })
    }
    return { cwd: resolvedCwd, source: sourceType, rawDiff, files: collected }
  }

  if (Array.isArray(files) && files.length > 0) {
    sourceType = 'files'
    for (const entry of files) {
      const targetPath = typeof entry === 'string' ? entry : entry.file
      const explicitLines = typeof entry === 'object' && Array.isArray(entry.lines) ? entry.lines : null
      const { absPath, relPath } = normalizeRelPath(resolvedCwd, targetPath)
      if (!existsSync(absPath) || !statSync(absPath).isFile()) continue
      const isTest = isTestFile(relPath)
      const language = detectLanguage(relPath)
      if (!includeTests && isTest) continue
      if (onlySupported && !language) continue
      const content = readFileSync(absPath, 'utf8')
      const lineCount = content.split(/\r?\n/).length
      const allLines = explicitLines || Array.from({ length: lineCount }, (_, idx) => idx + 1)
      const executableLines = language
        ? filterExecutableChangedLines(content, explicitLines, language)
        : allLines
      if (executableLines.length === 0 && !includeTests) continue
      collected.push({
        relPath,
        absPath,
        language,
        isTest,
        changedLines: allLines,
        executableLines,
        content,
      })
    }
    return { cwd: resolvedCwd, source: sourceType, rawDiff, files: collected }
  }

  // 自动通过 git diff -U0 采集变更
  const insideRepo = await runGit(resolvedCwd, ['rev-parse', '--is-inside-work-tree'])
  if (insideRepo.exitCode !== 0 || insideRepo.stdout.trim() !== 'true') {
    throw new Error(`Not a Git repository: ${resolvedCwd}. Pass --files or --diff to run outside Git.`)
  }

  let diffArgs
  if (staged) {
    diffArgs = ['diff', '-U0', '--no-color', '--staged']
  } else if (baseRef) {
    diffArgs = ['diff', '-U0', '--no-color', `${baseRef}...HEAD`]
  } else {
    const hasHead = await runGit(resolvedCwd, ['rev-parse', '--verify', 'HEAD'])
    diffArgs = hasHead.exitCode === 0
      ? ['diff', '-U0', '--no-color', 'HEAD']
      : ['diff', '-U0', '--no-color', '--cached']
  }

  let gitDiff = await runGit(resolvedCwd, diffArgs)
  // 若 baseRef...HEAD 失败（如无共同祖先），回退为两点 diff
  if (gitDiff.exitCode !== 0 && baseRef) {
    gitDiff = await runGit(resolvedCwd, ['diff', '-U0', '--no-color', baseRef])
  }
  rawDiff = gitDiff.stdout || ''

  const seenPaths = new Set()
  const parsed = parseUnifiedDiff(rawDiff, { includeTests, onlySupported })
  for (const item of parsed) {
    const absPath = resolve(resolvedCwd, item.relPath)
    if (!existsSync(absPath) || !statSync(absPath).isFile()) continue
    const content = readFileSync(absPath, 'utf8')
    const executableLines = item.language
      ? filterExecutableChangedLines(content, item.changedLines, item.language)
      : item.changedLines
    seenPaths.add(item.relPath)
    collected.push({
      relPath: item.relPath,
      absPath,
      language: item.language,
      isTest: item.isTest,
      changedLines: item.changedLines,
      executableLines,
      content,
    })
  }

  // 合并未跟踪新文件（AI 代理新创建但尚未 git add 的文件）
  if (includeUntracked && !staged && !baseRef) {
    const untracked = await runGit(resolvedCwd, ['ls-files', '--others', '--exclude-standard'])
    if (untracked.exitCode === 0 && untracked.stdout.trim()) {
      for (const rawRel of untracked.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        const relPath = rawRel.replace(/\\/g, '/')
        if (seenPaths.has(relPath)) continue
        const isTest = isTestFile(relPath)
        const language = detectLanguage(relPath)
        if (!includeTests && isTest) continue
        if (onlySupported && !language) continue
        const absPath = resolve(resolvedCwd, relPath)
        if (!existsSync(absPath) || !statSync(absPath).isFile()) continue
        const content = readFileSync(absPath, 'utf8')
        const lineCount = content.split(/\r?\n/).length
        const allLines = Array.from({ length: lineCount }, (_, idx) => idx + 1)
        const executableLines = language
          ? filterExecutableChangedLines(content, null, language)
          : allLines
        if (executableLines.length === 0) continue
        seenPaths.add(relPath)
        collected.push({
          relPath,
          absPath,
          language,
          isTest,
          changedLines: allLines,
          executableLines,
          content,
        })
      }
    }
  }

  return {
    cwd: resolvedCwd,
    source: sourceType,
    rawDiff,
    files: collected,
  }
}
