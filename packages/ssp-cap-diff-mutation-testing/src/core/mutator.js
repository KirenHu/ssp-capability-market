/**
 * 多语言 Diff 变异生成器（支持 JavaScript / TypeScript / MJS / CJS 及 Python）。
 *
 * 严格词法安全：
 * - 逐行跟踪块注释、行注释、单/双/模板字符串、Python 三引号文档字符串以及 JS 正则字面量
 * - 仅对 `code` 词法区间实施变异，绝不误改注释或字符串常量
 * - 提供 8 种高信噪比确定性变异算子：
 *   1. equality_flip    (=== ↔ !==, == ↔ !=)
 *   2. boundary_flip    (>= ↔ >, <= ↔ <)
 *   3. logical_flip     (&& ↔ ||, Python and ↔ or)
 *   4. boolean_flip     (true ↔ false, Python True ↔ False)
 *   5. arithmetic_flip  (+ ↔ -, * ↔ /)
 *   6. return_mutation  (return expr → return !(expr) / early return removal)
 *   7. guard_inversion  (if (cond) → if (!(cond)) / Python if cond: → if not (cond):)
 *   8. nullish_fallback (?? → || / Python is not None ↔ is None)
 */

import { detectLanguage } from './diff-parser.js'

export const MUTATION_OPERATORS = Object.freeze({
  equality_flip: {
    id: 'equality_flip',
    label: 'Equality Flip',
    description: 'Invert equality operator (=== ↔ !==, == ↔ !=)',
  },
  boundary_flip: {
    id: 'boundary_flip',
    label: 'Boundary Flip',
    description: 'Shift comparison boundary (>= ↔ >, <= ↔ <)',
  },
  logical_flip: {
    id: 'logical_flip',
    label: 'Logical Flip',
    description: 'Flip logical connective (&& ↔ ||, and ↔ or)',
  },
  boolean_flip: {
    id: 'boolean_flip',
    label: 'Boolean Flip',
    description: 'Flip boolean literal (true ↔ false, True ↔ False)',
  },
  arithmetic_flip: {
    id: 'arithmetic_flip',
    label: 'Arithmetic Flip',
    description: 'Flip arithmetic operator (+ ↔ -, * ↔ /)',
  },
  return_mutation: {
    id: 'return_mutation',
    label: 'Return Mutation',
    description: 'Negate return value or remove early return',
  },
  guard_inversion: {
    id: 'guard_inversion',
    label: 'Guard Inversion',
    description: 'Invert branch guard condition (if cond → if !(cond))',
  },
  nullish_fallback: {
    id: 'nullish_fallback',
    label: 'Nullish Fallback',
    description: 'Weaken nullish/None fallback (?? → ||, is not None ↔ is None)',
  },
})

export const ALL_OPERATOR_IDS = Object.freeze(Object.keys(MUTATION_OPERATORS))

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'yield', 'await',
])

const UNARY_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'if', 'elif', 'while', 'not', 'and', 'or', 'in', 'else',
])

function isRegexStart(line, slashIdx) {
  let j = slashIdx - 1
  while (j >= 0 && /\s/.test(line[j])) j -= 1
  if (j < 0) return true
  const prev = line[j]
  if ('=(:,[!&|?{};+-*%^~<>'.includes(prev)) return true
  const before = line.slice(0, j + 1)
  const kwMatch = before.match(/([A-Za-z_$][\w$]*)$/)
  return Boolean(kwMatch && REGEX_PREV_KEYWORDS.has(kwMatch[1]))
}

/**
 * 词法切分单行代码，区分 code / string / comment / regex，并跨行维护多行注释与三引号状态。
 */
export function scanLineSpans(line, language, state = { inBlockComment: false, inTriple: null }) {
  const spans = []
  let inBlockComment = Boolean(state.inBlockComment)
  let inTriple = state.inTriple || null

  const pushSpan = (type, start, end) => {
    if (end <= start) return
    const prev = spans[spans.length - 1]
    if (prev && prev.type === type && prev.end === start) {
      prev.end = end
      prev.text = line.slice(prev.start, end)
    } else {
      spans.push({ type, start, end, text: line.slice(start, end) })
    }
  }

  let i = 0
  if (language === 'python') {
    while (i < line.length) {
      if (inTriple) {
        const closeIdx = line.indexOf(inTriple, i)
        if (closeIdx < 0) {
          pushSpan('string', i, line.length)
          return { spans, nextState: { inBlockComment: false, inTriple } }
        }
        pushSpan('string', i, closeIdx + 3)
        i = closeIdx + 3
        inTriple = null
        continue
      }

      const ch = line[i]
      if (ch === '#') {
        pushSpan('comment', i, line.length)
        break
      }

      // 处理 Python 字符串（支持 r/f/b/u 前缀与三引号）
      const tri = line.slice(i, i + 3)
      if (tri === '"""' || tri === "'''") {
        const closeIdx = line.indexOf(tri, i + 3)
        if (closeIdx < 0) {
          pushSpan('string', i, line.length)
          return { spans, nextState: { inBlockComment: false, inTriple: tri } }
        }
        pushSpan('string', i, closeIdx + 3)
        i = closeIdx + 3
        continue
      }

      if (ch === '\'' || ch === '"') {
        const start = i
        i += 1
        while (i < line.length) {
          if (line[i] === '\\') {
            i += 2
            continue
          }
          if (line[i] === ch) {
            i += 1
            break
          }
          i += 1
        }
        pushSpan('string', start, i)
        continue
      }

      pushSpan('code', i, i + 1)
      i += 1
    }
    return { spans, nextState: { inBlockComment: false, inTriple } }
  }

  // JS / TS 词法扫描
  while (i < line.length) {
    if (inBlockComment) {
      const closeIdx = line.indexOf('*/', i)
      if (closeIdx < 0) {
        pushSpan('comment', i, line.length)
        return { spans, nextState: { inBlockComment: true, inTriple: null } }
      }
      pushSpan('comment', i, closeIdx + 2)
      i = closeIdx + 2
      inBlockComment = false
      continue
    }

    const ch = line[i]
    const next = line[i + 1]

    if (ch === '/' && next === '/') {
      pushSpan('comment', i, line.length)
      break
    }

    if (ch === '/' && next === '*') {
      const start = i
      const closeIdx = line.indexOf('*/', i + 2)
      if (closeIdx < 0) {
        pushSpan('comment', start, line.length)
        return { spans, nextState: { inBlockComment: true, inTriple: null } }
      }
      pushSpan('comment', start, closeIdx + 2)
      i = closeIdx + 2
      continue
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      const start = i
      const quote = ch
      i += 1
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2
          continue
        }
        if (line[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      pushSpan('string', start, i)
      continue
    }

    if (ch === '/' && isRegexStart(line, i)) {
      const start = i
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2
          continue
        }
        if (line[j] === '[') inClass = true
        else if (line[j] === ']') inClass = false
        else if (line[j] === '/' && !inClass) {
          j += 1
          while (j < line.length && /[a-z]/i.test(line[j])) j += 1
          closed = true
          break
        }
        j += 1
      }
      if (closed) {
        pushSpan('regex', start, j)
        i = j
        continue
      }
    }

    pushSpan('code', i, i + 1)
    i += 1
  }

  return { spans, nextState: { inBlockComment, inTriple: null } }
}

function hasBalancedDelimiters(text) {
  const stack = []
  const pairs = { '(': ')', '[': ']', '{': '}' }
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (pairs[ch]) {
      stack.push(pairs[ch])
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0 || stack.pop() !== ch) return false
    }
  }
  return !quote && stack.length === 0
}

function isImportOrExportDeclaration(codePrefix, language) {
  const trimmed = codePrefix.trim()
  if (language === 'python') {
    return /^(import\s+|from\s+\S+\s+import\s+)/.test(trimmed)
  }
  return /^(import\s+|export\s+.*\s+from\s+|export\s+\*\s+from\s+)/.test(trimmed)
}

function isUnaryArithmetic(line, idx) {
  let j = idx - 1
  while (j >= 0 && /\s/.test(line[j])) j -= 1
  if (j < 0) return true
  const prev = line[j]
  if ('([{,=?:!&|;+-*/<>^~'.includes(prev)) return true
  const before = line.slice(0, j + 1)
  const kwMatch = before.match(/([A-Za-z_$][\w$]*)$/)
  return Boolean(kwMatch && UNARY_PREV_KEYWORDS.has(kwMatch[1]))
}

function isStringConcatPlus(line, spans, plusIdx) {
  // 检查 + 左侧紧邻（跳过空白）是否为字符串区间
  let left = plusIdx - 1
  while (left >= 0 && /\s/.test(line[left])) left -= 1
  let right = plusIdx + 1
  while (right < line.length && /\s/.test(line[right])) right += 1

  for (const sp of spans) {
    if (sp.type !== 'string') continue
    if (left >= sp.start && left < sp.end) return true
    if (right >= sp.start && right < sp.end) return true
  }
  return false
}

function isGenericOrJsxAngle(line, idx, ch) {
  if (ch === '<') {
    if (line[idx + 1] === '/' || line[idx + 1] === '!') return true
    // TypeScript 泛型如 Array<string> / Map<K, V>
    if (idx > 0 && /[A-Za-z0-9_$]/.test(line[idx - 1]) && idx + 1 < line.length && /[A-Za-z_$]/.test(line[idx + 1])) {
      const rest = line.slice(idx + 1)
      if (/^[A-Za-z0-9_$,\s|&[\]?]+>/.test(rest)) return true
    }
    // JSX 开始标签 <Component ...>
    if (idx + 1 < line.length && /[A-Z]/.test(line[idx + 1]) && (idx === 0 || /[\s(=:,?]/.test(line[idx - 1]))) {
      return true
    }
  }
  if (ch === '>') {
    if (idx > 0 && (line[idx - 1] === '/' || line[idx - 1] === '=' || line[idx - 1] === '-')) return true
    // 匹配泛型闭合 >
    const before = line.slice(0, idx)
    if (/[A-Za-z0-9_$]<[A-Za-z0-9_$,\s|&[\]?]+$/.test(before)) return true
  }
  return false
}

function findMatchingParen(str, openIdx) {
  let depth = 0
  let quote = null
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * 为单行代码生成候选变异列表（不含跨文件编号）。
 */
export function generateLineMutations(line, language, spans, enabledOperators) {
  const candidates = []
  const seenMutatedLines = new Set()

  const codeJoined = spans
    .filter((s) => s.type === 'code')
    .map((s) => s.text)
    .join('')

  if (!codeJoined.trim()) return candidates
  if (isImportOrExportDeclaration(codeJoined, language)) return candidates

  const addCandidate = (operator, column, originalToken, replacementToken, mutatedLine, detail) => {
    if (!enabledOperators.has(operator)) return
    if (mutatedLine === line) return
    if (seenMutatedLines.has(mutatedLine)) return
    seenMutatedLines.add(mutatedLine)
    candidates.push({
      operator,
      operatorLabel: MUTATION_OPERATORS[operator].label,
      column: column + 1,
      originalToken,
      replacementToken,
      originalLine: line,
      mutatedLine,
      description: detail || `${originalToken} → ${replacementToken}`,
    })
  }

  const replaceRange = (start, end, replacement) => line.slice(0, start) + replacement + line.slice(end)

  // 逐个 code span 扫描词法级算子（算子 1, 2, 3, 4, 5, 8）
  for (const span of spans) {
    if (span.type !== 'code') continue
    const text = span.text
    const base = span.start

    let i = 0
    while (i < text.length) {
      const absIdx = base + i
      const ch = text[i]
      const next = text[i + 1]
      const next2 = text[i + 2]
      const prevGlobal = absIdx > 0 ? line[absIdx - 1] : ''

      // 1. Equality flip: === / !== / == / !=
      if (language !== 'python' && ((ch === '=' && next === '=' && next2 === '=') || (ch === '!' && next === '=' && next2 === '='))) {
        const tok = ch === '=' ? '===' : '!=='
        const rep = ch === '=' ? '!==' : '==='
        addCandidate('equality_flip', absIdx, tok, rep, replaceRange(absIdx, absIdx + 3, rep))
        i += 3
        continue
      }
      if ((ch === '=' && next === '=') || (ch === '!' && next === '=')) {
        const tok = ch === '=' ? '==' : '!='
        const rep = ch === '=' ? '!=' : '=='
        addCandidate('equality_flip', absIdx, tok, rep, replaceRange(absIdx, absIdx + 2, rep))
        i += 2
        continue
      }

      // 8. Nullish fallback: JS/TS `??` -> `||`
      if (language !== 'python' && ch === '?' && next === '?' && next2 !== '=') {
        addCandidate('nullish_fallback', absIdx, '??', '||', replaceRange(absIdx, absIdx + 2, '||'))
        i += 2
        continue
      }

      // 2. Boundary flip: >= / <= / > / <
      if ((ch === '>' || ch === '<') && next === '=') {
        const tok = `${ch}=`
        const rep = ch
        addCandidate('boundary_flip', absIdx, tok, rep, replaceRange(absIdx, absIdx + 2, rep))
        i += 2
        continue
      }
      if ((ch === '>' || ch === '<') && next !== ch && prevGlobal !== ch && next !== '=' && !(ch === '>' && prevGlobal === '=')) {
        if (!isGenericOrJsxAngle(line, absIdx, ch)) {
          const rep = `${ch}=`
          addCandidate('boundary_flip', absIdx, ch, rep, replaceRange(absIdx, absIdx + 1, rep))
        }
        i += 1
        continue
      }

      // 3. Logical flip: JS/TS `&&` <-> `||`
      if (language !== 'python' && ((ch === '&' && next === '&' && next2 !== '=') || (ch === '|' && next === '|' && next2 !== '='))) {
        const tok = ch === '&' ? '&&' : '||'
        const rep = ch === '&' ? '||' : '&&'
        addCandidate('logical_flip', absIdx, tok, rep, replaceRange(absIdx, absIdx + 2, rep))
        i += 2
        continue
      }

      // 5. Arithmetic flip: + <-> -, * <-> /
      if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
        const isCompound = next === '=' || next === ch || prevGlobal === ch || (ch === '-' && next === '>') || (ch === '=' && next === '>')
        if (!isCompound && !isUnaryArithmetic(line, absIdx)) {
          if (ch === '+' && isStringConcatPlus(line, spans, absIdx)) {
            i += 1
            continue
          }
          const map = { '+': '-', '-': '+', '*': '/', '/': '*' }
          const rep = map[ch]
          addCandidate('arithmetic_flip', absIdx, ch, rep, replaceRange(absIdx, absIdx + 1, rep))
        }
        i += 1
        continue
      }

      // 关键字与布尔字面量扫描
      if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
        let end = i + 1
        while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end += 1
        const word = text.slice(i, end)
        const isPropertyAccess = prevGlobal === '.'

        if (!isPropertyAccess) {
          // 4. Boolean literal flip
          if (language !== 'python' && (word === 'true' || word === 'false')) {
            const rep = word === 'true' ? 'false' : 'true'
            addCandidate('boolean_flip', absIdx, word, rep, replaceRange(absIdx, absIdx + word.length, rep))
          } else if (language === 'python' && (word === 'True' || word === 'False')) {
            const rep = word === 'True' ? 'False' : 'True'
            addCandidate('boolean_flip', absIdx, word, rep, replaceRange(absIdx, absIdx + word.length, rep))
          }

          // 3. Python logical flip: and <-> or
          if (language === 'python' && (word === 'and' || word === 'or')) {
            const rep = word === 'and' ? 'or' : 'and'
            addCandidate('logical_flip', absIdx, word, rep, replaceRange(absIdx, absIdx + word.length, rep))
          }

          // 8. Python nullish fallback: `is not None` <-> `is None`
          if (language === 'python' && word === 'is') {
            const rest = text.slice(i)
            const notNoneMatch = rest.match(/^is\s+not\s+None\b/)
            const isNoneMatch = !notNoneMatch && rest.match(/^is\s+None\b/)
            if (notNoneMatch) {
              addCandidate(
                'nullish_fallback',
                absIdx,
                notNoneMatch[0],
                'is None',
                replaceRange(absIdx, absIdx + notNoneMatch[0].length, 'is None'),
              )
              i += notNoneMatch[0].length
              continue
            }
            if (isNoneMatch) {
              addCandidate(
                'nullish_fallback',
                absIdx,
                isNoneMatch[0],
                'is not None',
                replaceRange(absIdx, absIdx + isNoneMatch[0].length, 'is not None'),
              )
              i += isNoneMatch[0].length
              continue
            }
          }
        }

        i = end
        continue
      }

      i += 1
    }
  }

  // 6. Return mutation（语句级：取反返回值或移除早退 return）
  if (enabledOperators.has('return_mutation')) {
    const firstComment = spans.find((s) => s.type === 'comment')
    const codePortionEnd = firstComment ? firstComment.start : line.length
    const codePortion = line.slice(0, codePortionEnd)
    const trailingComment = line.slice(codePortionEnd)

    if (language === 'python') {
      const bareReturn = codePortion.match(/^(\s*)return\s*$/)
      if (bareReturn) {
        addCandidate(
          'return_mutation',
          bareReturn[1].length,
          'return',
          'pass',
          `${bareReturn[1]}pass  # diffbite: skipped early return`,
          'Remove early return statement',
        )
      } else {
        const valReturn = codePortion.match(/^(\s*return\s+)(.+?)\s*$/)
        if (valReturn) {
          const expr = valReturn[2]
          if (hasBalancedDelimiters(expr) && !expr.endsWith('\\') && !expr.endsWith(':')) {
            const mutatedExpr = expr === 'None' ? 'True' : `not (${expr})`
            addCandidate(
              'return_mutation',
              valReturn[1].length,
              `return ${expr}`,
              `return ${mutatedExpr}`,
              `${valReturn[1]}${mutatedExpr}${trailingComment}`,
              `Negate return expression: return ${expr} → return ${mutatedExpr}`,
            )
          }
        }
      }
    } else {
      const bareReturn = codePortion.match(/^(\s*)return\s*;?\s*$/)
      if (bareReturn) {
        addCandidate(
          'return_mutation',
          bareReturn[1].length,
          'return',
          '/* removed return */',
          `${bareReturn[1]}/* diffbite: skipped early return */${trailingComment}`,
          'Remove early return statement',
        )
      } else {
        const valReturn = codePortion.match(/^(\s*return\s+)(.+?)(;?)\s*$/)
        if (valReturn) {
          const expr = valReturn[2].trim()
          const semi = valReturn[3]
          // 跳过多行字面量起始（如 `return {` 或 `return [`）
          if (
            expr &&
            !/[{([\],]$/.test(expr) &&
            !/^\{/.test(expr) &&
            hasBalancedDelimiters(expr)
          ) {
            const mutatedExpr = `!(${expr})`
            addCandidate(
              'return_mutation',
              valReturn[1].length,
              `return ${expr}`,
              `return ${mutatedExpr}`,
              `${valReturn[1]}${mutatedExpr}${semi}${trailingComment}`,
              `Negate return expression: return ${expr} → return ${mutatedExpr}`,
            )
          }
        }
      }
    }
  }

  // 7. Guard condition inversion（语句级：`if (cond)` -> `if (!(cond))` / Python `if cond:` -> `if not (cond):`）
  if (enabledOperators.has('guard_inversion')) {
    if (language === 'python') {
      const pyIf = line.match(/^(\s*(?:if|elif)\s+)(.+?)(\s*:(?:\s*#.*)?)$/)
      if (pyIf) {
        const cond = pyIf[2].trim()
        if (cond && hasBalancedDelimiters(cond)) {
          const mutated = `${pyIf[1]}not (${cond})${pyIf[3]}`
          addCandidate(
            'guard_inversion',
            pyIf[1].length,
            cond,
            `not (${cond})`,
            mutated,
            `Invert guard condition: ${cond} → not (${cond})`,
          )
        }
      }
    } else {
      const jsIf = line.match(/^(\s*(?:else\s+)?if\s*)\(/)
      if (jsIf) {
        const openIdx = jsIf[1].length
        const closeIdx = findMatchingParen(line, openIdx)
        if (closeIdx > openIdx + 1) {
          const cond = line.slice(openIdx + 1, closeIdx).trim()
          if (cond) {
            const mutated = `${line.slice(0, openIdx + 1)}!(${cond})${line.slice(closeIdx)}`
            addCandidate(
              'guard_inversion',
              openIdx + 1,
              `if (${cond})`,
              `if (!(${cond}))`,
              mutated,
              `Invert guard condition: if (${cond}) → if (!(${cond}))`,
            )
          }
        }
      }
    }
  }

  return candidates
}

/**
 * 为单个文件的目标变更行生成完整变异体列表。
 */
export function generateMutantsForFile({
  file,
  content,
  changedLines,
  language = null,
  operators = ALL_OPERATOR_IDS,
}) {
  const detectedLang = language || detectLanguage(file)
  if (!detectedLang) return []

  const enabledOperators = new Set(Array.isArray(operators) && operators.length > 0 ? operators : ALL_OPERATOR_IDS)
  const lineSet = Array.isArray(changedLines) ? new Set(changedLines) : null
  const lines = String(content || '').split(/\r?\n/)
  const eol = String(content || '').includes('\r\n') ? '\r\n' : '\n'

  const mutants = []
  let lexerState = { inBlockComment: false, inTriple: null }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1
    const line = lines[idx]
    const { spans, nextState } = scanLineSpans(line, detectedLang, lexerState)
    lexerState = nextState

    if (lineSet && !lineSet.has(lineNo)) continue

    const lineCandidates = generateLineMutations(line, detectedLang, spans, enabledOperators)
    for (const candidate of lineCandidates) {
      const mutatedLines = lines.slice()
      mutatedLines[idx] = candidate.mutatedLine
      mutants.push({
        file,
        line: lineNo,
        column: candidate.column,
        language: detectedLang,
        operator: candidate.operator,
        operatorLabel: candidate.operatorLabel,
        originalToken: candidate.originalToken,
        replacementToken: candidate.replacementToken,
        description: candidate.description,
        originalLine: candidate.originalLine.trim(),
        mutatedLine: candidate.mutatedLine.trim(),
        mutatedSource: mutatedLines.join(eol),
      })
    }
  }

  return mutants
}

/**
 * 为多文件 Diff 集合生成带确定性编号的变异体列表，并支持上限裁剪（跨文件均衡轮询）。
 */
export function generateMutants(changedFiles, options = {}) {
  const {
    maxMutants = 60,
    operators = ALL_OPERATOR_IDS,
  } = options

  const buckets = []
  for (const fileInfo of changedFiles) {
    const fileMutants = generateMutantsForFile({
      file: fileInfo.relPath,
      content: fileInfo.content,
      changedLines: fileInfo.executableLines || fileInfo.changedLines,
      language: fileInfo.language,
      operators,
    })
    if (fileMutants.length > 0) {
      buckets.push(fileMutants)
    }
  }

  // 确定性轮询均衡抽取，避免单个大文件吃满 maxMutants 配额
  const selected = []
  let round = 0
  while (selected.length < maxMutants) {
    let progressed = false
    for (const bucket of buckets) {
      if (round < bucket.length && selected.length < maxMutants) {
        selected.push(bucket[round])
        progressed = true
      }
    }
    if (!progressed) break
    round += 1
  }

  return selected.map((mutant, idx) => ({
    id: `mut-${String(idx + 1).padStart(3, '0')}`,
    ...mutant,
  }))
}
