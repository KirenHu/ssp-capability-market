/**
 * AI-Slop 与假测试静态审计引擎（7 大高信噪比检测规则）。
 *
 * 覆盖 AI 编程代理最高频的 7 类隐患：
 * 1. zero_assertion_test       零断言假测试（test/it/def test_ 内无任何 assert/expect）
 * 2. tautology_assertion       永真套话断言（expect(true).toBe(true), assert.equal(1, 1), assert True）
 * 3. swallowed_exception       吞异常空块（catch {} 或 Python except: pass）
 * 4. lint_type_escape          屏蔽类型/Lint 逃生舱（@ts-ignore, @ts-nocheck, eslint-disable, noqa）
 * 5. unfinished_placeholder    未完成占位符（TODO, FIXME, NotImplementedError, throw new Error('not implemented')）
 * 6. unsafe_exec_or_secret     高危动态执行与硬编码密钥（eval(, new Function(, API Key/Token/私钥，自动脱敏）
 * 7. undeclared_package_import 未声明依赖包导入（抗 AI 幻觉包 / slopsquatting 防护）
 */

import { existsSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { detectLanguage, isTestFile } from './diff-parser.js'
import { scanLineSpans } from './mutator.js'

export const SLOP_RULES = Object.freeze({
  zero_assertion_test: {
    id: 'zero_assertion_test',
    severity: 'high',
    title: 'Zero-Assertion Fake Test',
    remediation: 'Add concrete assertions (assert / expect) verifying observable outputs or errors.',
  },
  tautology_assertion: {
    id: 'tautology_assertion',
    severity: 'high',
    title: 'Tautology Assertion',
    remediation: 'Replace self-comparing or constant-true assertions with checks against real production outputs.',
  },
  swallowed_exception: {
    id: 'swallowed_exception',
    severity: 'medium',
    title: 'Swallowed Exception',
    remediation: 'Handle, log, or rethrow caught exceptions instead of silently swallowing errors.',
  },
  lint_type_escape: {
    id: 'lint_type_escape',
    severity: 'medium',
    title: 'Lint / Type Escape Hatch',
    remediation: 'Fix the underlying type or lint violation instead of suppressing compiler checks.',
  },
  unfinished_placeholder: {
    id: 'unfinished_placeholder',
    severity: 'medium',
    title: 'Unfinished Placeholder',
    remediation: 'Complete the stubbed logic or remove stale TODO/FIXME placeholders before merge.',
  },
  unsafe_exec_or_secret: {
    id: 'unsafe_exec_or_secret',
    severity: 'high',
    title: 'Unsafe Dynamic Exec or Hardcoded Secret',
    remediation: 'Eliminate eval()/new Function()/shell=True and move credentials to environment variables.',
  },
  undeclared_package_import: {
    id: 'undeclared_package_import',
    severity: 'high',
    title: 'Undeclared Package Import (Slopsquatting Guard)',
    remediation: 'Verify the package exists, audit it, and declare it explicitly in package.json dependencies.',
  },
})

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
])

const ASSERTION_CALL_RE = /\b(assert|expect|should|rejects|doesNotReject|throws|doesNotThrow|fail|strictEqual|deepStrictEqual|deepEqual|notEqual|notStrictEqual|match|doesNotMatch|ok|equal|pytest\.raises|assertEqual|assertTrue|assertFalse|assertRaises|assertIn|assertIsNone|assertIsNotNone|assertAlmostEqual)\b/

const SECRET_PATTERNS = [
  { label: 'OpenAI/Anthropic API key', regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g },
  { label: 'GitHub token', regex: /\bgh[pousr]_[A-Za-z0-9]{24,}\b/g },
  { label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'Google API key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'Slack token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { label: 'Private key header', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
  {
    label: 'Hardcoded secret assignment',
    regex: /\b(?:api_?key|secret_?key|access_?token|auth_?token|private_?key|client_?secret|db_?password)\s*[:=]\s*['"`]([A-Za-z0-9/+_.-]{16,})['"`]/gi,
  },
]

function redactSnippet(text) {
  let out = String(text || '')
  for (const { regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0
    out = out.replace(regex, (match) => {
      if (match.length <= 10) return '[REDACTED]'
      return `${match.slice(0, 6)}...[REDACTED]`
    })
  }
  return out.trim().slice(0, 180)
}

function findNearestPackageJson(startFilePath, stopDir) {
  let dir = dirname(resolve(startFilePath))
  const boundary = stopDir ? resolve(stopDir) : null
  while (true) {
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, 'utf8'))
      } catch {
        return null
      }
    }
    if (boundary && dir === boundary) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function extractPackageName(specifier) {
  if (!specifier || typeof specifier !== 'string') return null
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('http://') ||
    specifier.startsWith('https://') ||
    specifier.startsWith('file:') ||
    specifier.startsWith('data:')
  ) {
    return null
  }
  if (NODE_BUILTINS.has(specifier)) return null
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
  }
  return specifier.split('/')[0]
}

function getLineNumberAt(content, index) {
  let line = 1
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1
  }
  return line
}

function extractBalancedBraceBody(content, openBraceIdx) {
  let depth = 0
  let quote = null
  let inLineComment = false
  let inBlockComment = false

  for (let i = openBraceIdx; i < content.length; i += 1) {
    const ch = content[i]
    const next = content[i + 1]

    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 1
      }
      continue
    }
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 1
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return { body: content.slice(openBraceIdx + 1, i), endIdx: i }
      }
    }
  }
  return null
}

function stripCommentsAndStrings(code, language) {
  if (language === 'python') {
    return code
      .replace(/#.*$/gm, '')
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '""')
  }
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
}

function isLineSelected(lineNo, lineSet) {
  return !lineSet || lineSet.has(lineNo)
}

function detectZeroAssertionTests(content, language, relPath, lineSet, findings) {
  if (!isTestFile(relPath)) return

  if (language === 'python') {
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(/^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/)
      if (!m) continue
      const baseIndent = m[1].length
      const testName = m[2]
      const startLine = i + 1
      const bodyLines = []
      let j = i + 1
      while (j < lines.length) {
        const l = lines[j]
        if (l.trim() === '') {
          bodyLines.push(l)
          j += 1
          continue
        }
        const indent = l.match(/^(\s*)/)[1].length
        if (indent <= baseIndent) break
        bodyLines.push(l)
        j += 1
      }
      const endLine = j
      const touchesChanged = !lineSet || Array.from({ length: endLine - startLine + 1 }, (_, k) => startLine + k).some((ln) => lineSet.has(ln))
      if (!touchesChanged) continue

      const cleanedBody = stripCommentsAndStrings(bodyLines.join('\n'), 'python')
      if (!ASSERTION_CALL_RE.test(cleanedBody)) {
        findings.push({
          rule: 'zero_assertion_test',
          severity: SLOP_RULES.zero_assertion_test.severity,
          title: SLOP_RULES.zero_assertion_test.title,
          file: relPath,
          line: startLine,
          message: `Test function "${testName}" executes without any assertion or pytest.raises check.`,
          snippet: lines[i].trim(),
          remediation: SLOP_RULES.zero_assertion_test.remediation,
        })
      }
    }
    return
  }

  // JS / TS: test('name', () => { ... }) / it('name', async function() { ... })
  const testStartRe = /\b(?:test|it|Deno\.test)\s*(?:\.(?:only|concurrent))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*,\s*(?:async\s+)?(?:function\s*\([^)]*\)|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)\s*\{/g
  let match
  while ((match = testStartRe.exec(content)) !== null) {
    const testName = match[2]
    const openBraceIdx = match.index + match[0].length - 1
    const extracted = extractBalancedBraceBody(content, openBraceIdx)
    if (!extracted) continue
    const startLine = getLineNumberAt(content, match.index)
    const endLine = getLineNumberAt(content, extracted.endIdx)

    const touchesChanged = !lineSet || Array.from({ length: endLine - startLine + 1 }, (_, k) => startLine + k).some((ln) => lineSet.has(ln))
    if (!touchesChanged) continue

    const cleanedBody = stripCommentsAndStrings(extracted.body, language)
    if (!ASSERTION_CALL_RE.test(cleanedBody)) {
      findings.push({
        rule: 'zero_assertion_test',
        severity: SLOP_RULES.zero_assertion_test.severity,
        title: SLOP_RULES.zero_assertion_test.title,
        file: relPath,
        line: startLine,
        message: `Test case "${testName}" contains zero assertions (no assert/expect calls).`,
        snippet: match[0].replace(/\s+/g, ' ').trim().slice(0, 140),
        remediation: SLOP_RULES.zero_assertion_test.remediation,
      })
    }
  }
}

function detectTautologyAssertions(lines, language, relPath, lineSet, findings) {
  const jsTautologyRes = [
    /\bexpect\s*\(\s*(true|false|null|undefined|\d+|'[^']*'|"[^"]*")\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
    /\bexpect\s*\(\s*([A-Za-z_$][\w$.]*)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
    /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/,
    /\bexpect\s*\(\s*false\s*\)\s*\.\s*toBeFalsy\s*\(\s*\)/,
    /\bassert(?:\.(?:strictEqual|equal|deepEqual|deepStrictEqual))?\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*[,)]/,
    /\bassert(?:\.(?:strictEqual|equal|deepEqual|deepStrictEqual))?\s*\(\s*([A-Za-z_$][\w$.]*)\s*,\s*\1\s*[,)]/,
    /\bassert(?:\.ok)?\s*\(\s*true\s*[,)]/,
  ]

  const pyTautologyRes = [
    /^\s*assert\s+True\b/,
    /^\s*assert\s+(True|False|\d+|'[^']*'|"[^"]*")\s*==\s*\1\b/,
    /^\s*assert\s+([A-Za-z_][\w.]*)\s*==\s*\1\b/,
    /\bself\.assertEqual\s*\(\s*([^,]+?)\s*,\s*\1\s*\)/,
    /\bself\.assertTrue\s*\(\s*True\s*\)/,
  ]

  const patterns = language === 'python' ? pyTautologyRes : jsTautologyRes

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    if (!isLineSelected(lineNo, lineSet)) continue
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue

    for (const re of patterns) {
      if (re.test(line)) {
        findings.push({
          rule: 'tautology_assertion',
          severity: SLOP_RULES.tautology_assertion.severity,
          title: SLOP_RULES.tautology_assertion.title,
          file: relPath,
          line: lineNo,
          message: 'Assertion always evaluates to true regardless of production code behavior.',
          snippet: trimmed.slice(0, 160),
          remediation: SLOP_RULES.tautology_assertion.remediation,
        })
        break
      }
    }
  }
}

function getSpansPerLine(lines, language) {
  const perLine = []
  let state = { inBlockComment: false, inTriple: null }
  for (const line of lines) {
    const { spans, nextState } = scanLineSpans(line, language, state)
    perLine.push(spans)
    state = nextState
  }
  return perLine
}

function getLineColAt(content, index) {
  let line = 1
  let lastNl = -1
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1
      lastNl = i
    }
  }
  return { line, col: index - lastNl - 1 }
}

function isIndexInCodeSpan(spans, col) {
  for (const sp of spans) {
    if (col >= sp.start && col < sp.end) {
      return sp.type === 'code'
    }
  }
  return false
}

function detectSwallowedExceptions(content, lines, spansPerLine, language, relPath, lineSet, findings) {
  if (language === 'python') {
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(/^(\s*)except(?:\s+[^:]+)?:\s*(#.*)?$/)
      if (!m) continue
      const lineNo = i + 1
      const baseIndent = m[1].length
      let j = i + 1
      const bodyStatements = []
      while (j < lines.length) {
        const trimmed = lines[j].trim()
        if (!trimmed || trimmed.startsWith('#')) {
          j += 1
          continue
        }
        const indent = lines[j].match(/^(\s*)/)[1].length
        if (indent <= baseIndent) break
        bodyStatements.push({ text: trimmed, lineNo: j + 1 })
        j += 1
      }
      if (
        bodyStatements.length === 1 &&
        (bodyStatements[0].text === 'pass' || bodyStatements[0].text === '...') &&
        (isLineSelected(lineNo, lineSet) || isLineSelected(bodyStatements[0].lineNo, lineSet))
      ) {
        findings.push({
          rule: 'swallowed_exception',
          severity: SLOP_RULES.swallowed_exception.severity,
          title: SLOP_RULES.swallowed_exception.title,
          file: relPath,
          line: lineNo,
          message: 'Python except block silently swallows exceptions with `pass`.',
          snippet: `${lines[i].trim()} ${bodyStatements[0].text}`,
          remediation: SLOP_RULES.swallowed_exception.remediation,
        })
      }
    }
    return
  }

  // JS / TS: 仅检测位于真实 code 词法区间内的空 catch 块（跳过注释与字符串）
  const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g
  let match
  while ((match = catchRe.exec(content)) !== null) {
    const { line: startLine, col } = getLineColAt(content, match.index)
    if (!isLineSelected(startLine, lineSet)) continue
    const lineSpans = spansPerLine[startLine - 1] || []
    if (!isIndexInCodeSpan(lineSpans, col)) continue

    const openIdx = match.index + match[0].length - 1
    const extracted = extractBalancedBraceBody(content, openIdx)
    if (!extracted) continue
    const cleaned = stripCommentsAndStrings(extracted.body, language).trim()
    if (cleaned === '') {
      findings.push({
        rule: 'swallowed_exception',
        severity: SLOP_RULES.swallowed_exception.severity,
        title: SLOP_RULES.swallowed_exception.title,
        file: relPath,
        line: startLine,
        message: 'Empty catch block silently swallows runtime exceptions.',
        snippet: content.slice(match.index, extracted.endIdx + 1).replace(/\s+/g, ' ').trim().slice(0, 140),
        remediation: SLOP_RULES.swallowed_exception.remediation,
      })
    }
  }
}

function detectLintTypeEscapes(lines, spansPerLine, relPath, lineSet, findings) {
  const escapeRe = /(@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable(?:-next-line|-line)?|#\s*noqa\b|#\s*type:\s*ignore\b|#\s*pylint:\s*disable=)/i
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    if (!isLineSelected(lineNo, lineSet)) continue
    const commentText = (spansPerLine[i] || [])
      .filter((sp) => sp.type === 'comment')
      .map((sp) => sp.text)
      .join(' ')
    if (!commentText) continue
    const m = commentText.match(escapeRe)
    if (!m) continue
    findings.push({
      rule: 'lint_type_escape',
      severity: SLOP_RULES.lint_type_escape.severity,
      title: SLOP_RULES.lint_type_escape.title,
      file: relPath,
      line: lineNo,
      message: `Suppression directive "${m[1].trim()}" bypasses static analysis or type checking.`,
      snippet: lines[i].trim().slice(0, 160),
      remediation: SLOP_RULES.lint_type_escape.remediation,
    })
  }
}

function detectUnfinishedPlaceholders(lines, spansPerLine, relPath, lineSet, findings) {
  const todoCommentRe = /\b(?:TODO|FIXME|XXX|HACK)\b(?:\s*[:(-]|.*$)/
  const notImplCodeRe = /\bNotImplementedError\b/
  const throwStubRe = /throw\s+new\s+Error\s*\(\s*['"`][^'"`]*(?:not\s+implemented|todo|placeholder|unimplemented)[^'"`]*['"`]\s*\)/i

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    if (!isLineSelected(lineNo, lineSet)) continue
    const spans = spansPerLine[i] || []
    const commentText = spans.filter((s) => s.type === 'comment').map((s) => s.text).join(' ')
    const codeText = spans.filter((s) => s.type === 'code').map((s) => s.text).join(' ')
    const line = lines[i]

    let label = null
    if (todoCommentRe.test(commentText)) {
      label = 'Unresolved TODO/FIXME marker'
    } else if (notImplCodeRe.test(codeText)) {
      label = 'NotImplementedError stub'
    } else if (codeText.includes('throw') && throwStubRe.test(line)) {
      label = 'Unimplemented Error throw'
    }

    if (label) {
      findings.push({
        rule: 'unfinished_placeholder',
        severity: SLOP_RULES.unfinished_placeholder.severity,
        title: SLOP_RULES.unfinished_placeholder.title,
        file: relPath,
        line: lineNo,
        message: `${label} found in changed code.`,
        snippet: line.trim().slice(0, 160),
        remediation: SLOP_RULES.unfinished_placeholder.remediation,
      })
    }
  }
}

function detectUnsafeExecAndSecrets(lines, spansPerLine, language, relPath, lineSet, findings) {
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    if (!isLineSelected(lineNo, lineSet)) continue
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue

    const codeOnly = (spansPerLine[i] || [])
      .filter((sp) => sp.type === 'code')
      .map((sp) => sp.text)
      .join(' ')

    // 1. 高危动态执行（仅检测真实 code 区间，避免误报提示文案/文档字符串）
    if (codeOnly.trim()) {
      if (language !== 'python' && (/(?<![.\w$])\beval\s*\(/.test(codeOnly) || /\bnew\s+Function\s*\(/.test(codeOnly))) {
        findings.push({
          rule: 'unsafe_exec_or_secret',
          severity: SLOP_RULES.unsafe_exec_or_secret.severity,
          title: SLOP_RULES.unsafe_exec_or_secret.title,
          file: relPath,
          line: lineNo,
          message: 'Unsafe dynamic code execution (`eval` or `new Function`) detected.',
          snippet: trimmed.slice(0, 160),
          remediation: SLOP_RULES.unsafe_exec_or_secret.remediation,
        })
        continue
      }
      if (language === 'python' && (/(?<![.\w])\b(?:eval|exec)\s*\(/.test(codeOnly) || /\bshell\s*=\s*True\b/.test(codeOnly))) {
        findings.push({
          rule: 'unsafe_exec_or_secret',
          severity: SLOP_RULES.unsafe_exec_or_secret.severity,
          title: SLOP_RULES.unsafe_exec_or_secret.title,
          file: relPath,
          line: lineNo,
          message: 'Unsafe dynamic execution (`eval`/`exec` or `shell=True`) detected.',
          snippet: trimmed.slice(0, 160),
          remediation: SLOP_RULES.unsafe_exec_or_secret.remediation,
        })
        continue
      }
    }

    // 2. 硬编码密钥检测（含脱敏输出，绝不在报告中泄露明文密钥）
    for (const { label, regex } of SECRET_PATTERNS) {
      regex.lastIndex = 0
      const m = regex.exec(line)
      if (!m) continue
      if (m[1] && /^(?:your[_-]|example|placeholder|changeme|dummy|test[_-]|xxxx+|0000+)/i.test(m[1])) {
        continue
      }
      findings.push({
        rule: 'unsafe_exec_or_secret',
        severity: SLOP_RULES.unsafe_exec_or_secret.severity,
        title: SLOP_RULES.unsafe_exec_or_secret.title,
        file: relPath,
        line: lineNo,
        message: `Potential hardcoded credential detected (${label}).`,
        snippet: redactSnippet(line),
        remediation: SLOP_RULES.unsafe_exec_or_secret.remediation,
      })
      break
    }
  }
}

function detectUndeclaredPackageImports(lines, language, relPath, absPath, cwd, lineSet, findings) {
  if (language === 'python') return

  const pkg = absPath ? findNearestPackageJson(absPath, cwd) : null
  if (!pkg) return

  const declared = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
    ...Object.keys(pkg.peerDependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ])
  if (typeof pkg.name === 'string' && pkg.name) {
    declared.add(pkg.name)
  }

  const importPatterns = [
    /\b(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    if (!isLineSelected(lineNo, lineSet)) continue
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue

    const flaggedOnLine = new Set()
    for (const re of importPatterns) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(line)) !== null) {
        const pkgName = extractPackageName(m[1])
        if (!pkgName || declared.has(pkgName) || flaggedOnLine.has(pkgName)) continue
        flaggedOnLine.add(pkgName)
        findings.push({
          rule: 'undeclared_package_import',
          severity: SLOP_RULES.undeclared_package_import.severity,
          title: SLOP_RULES.undeclared_package_import.title,
          file: relPath,
          line: lineNo,
          message: `Imported package "${pkgName}" is missing from package.json dependencies (possible hallucinated or undeclared package).`,
          snippet: trimmed.slice(0, 160),
          remediation: SLOP_RULES.undeclared_package_import.remediation,
        })
      }
    }
  }
}

/**
 * 对单个文件运行全套 7 类 AI-Slop 静态审计。
 */
export function auditFileSlop({
  file,
  absPath = null,
  cwd = process.cwd(),
  content,
  changedLines = null,
  language = null,
}) {
  const detectedLang = language || detectLanguage(file)
  if (!detectedLang) return []

  const text = String(content || '')
  const lines = text.split(/\r?\n/)
  const spansPerLine = getSpansPerLine(lines, detectedLang)
  const lineSet = Array.isArray(changedLines) && changedLines.length > 0 ? new Set(changedLines) : null
  const findings = []

  detectZeroAssertionTests(text, detectedLang, file, lineSet, findings)
  detectTautologyAssertions(lines, detectedLang, file, lineSet, findings)
  detectSwallowedExceptions(text, lines, spansPerLine, detectedLang, file, lineSet, findings)
  detectLintTypeEscapes(lines, spansPerLine, file, lineSet, findings)
  detectUnfinishedPlaceholders(lines, spansPerLine, file, lineSet, findings)
  detectUnsafeExecAndSecrets(lines, spansPerLine, detectedLang, file, lineSet, findings)
  detectUndeclaredPackageImports(lines, detectedLang, file, absPath, cwd, lineSet, findings)

  findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
  return findings
}

/**
 * 对一组变更文件（含源码与测试文件）执行完整 AI-Slop 审计并汇总健康分（0–100）。
 */
export function auditSlop(files, options = {}) {
  const cwd = options.cwd || process.cwd()
  const allFindings = []

  for (const fileInfo of files) {
    const fileFindings = auditFileSlop({
      file: fileInfo.relPath,
      absPath: fileInfo.absPath,
      cwd,
      content: fileInfo.content,
      changedLines: fileInfo.changedLines || null,
      language: fileInfo.language,
    })
    allFindings.push(...fileFindings)
  }

  const bySeverity = { high: 0, medium: 0, low: 0 }
  const byRule = {}
  for (const f of allFindings) {
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1
    byRule[f.rule] = (byRule[f.rule] || 0) + 1
  }

  const penalty = bySeverity.high * 20 + bySeverity.medium * 8 + bySeverity.low * 3
  const healthScore = Math.max(0, Math.min(100, 100 - penalty))

  return {
    ok: true,
    scannedFiles: files.length,
    healthScore,
    totalFindings: allFindings.length,
    bySeverity,
    byRule,
    findings: allFindings,
  }
}
