/**
 * 打码：规则命中的「密钥形态」不能把原值带进报告。
 * 指纹（sha256 前 8 位）用来跨行比对「是不是同一个值」，不可反推。
 */

import { createHash } from 'node:crypto'

/** 打码后的占位。 */
export const REDACTED = '[REDACTED]'

/** 证据最长多少字符。 */
export const MAX_EVIDENCE_CHARS = 240

/** 赋值/环境变量形态的密钥。 */
const SECRET_NAMES = /(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential)/i

/** 已知厂商 token 形态。 */
const VENDOR_TOKENS = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
]

/**
 * 值指纹：sha256 前 8 位。
 * @param {string} value 值
 * @returns {string} 指纹
 */
export function fingerprint(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 8)
}

/**
 * 这一行的密钥值（给指纹用；找不到返回 null）。
 * @param {string} line 原文
 * @returns {string|null} 值
 */
export function secretValueOf(line) {
  const text = String(line ?? '')
  for (const pattern of VENDOR_TOKENS) {
    pattern.lastIndex = 0
    const match = pattern.exec(text)
    if (match) return match[0]
  }
  const assignment = new RegExp(`(?:${SECRET_NAMES.source})\\s*[=:]\\s*['"]?([^\\s'"]{6,})`, 'i').exec(text)
  if (assignment) return assignment[1]
  return null
}

/**
 * 打码一行（用于证据字段）。
 * @param {string} line 原文
 * @returns {{evidence:string,evidenceRedacted:boolean}} 证据
 */
export function maskEvidence(line) {
  let text = String(line ?? '')
  let redacted = false
  for (const pattern of VENDOR_TOKENS) {
    pattern.lastIndex = 0
    const replaced = text.replace(pattern, REDACTED)
    if (replaced !== text) {
      redacted = true
      text = replaced
    }
  }
  if (SECRET_NAMES.test(text)) {
    const replaced = text.replace(
      new RegExp(`((?:${SECRET_NAMES.source})\\s*[=:]\\s*['"]?)([^\\s'"]{3,})`, 'gi'),
      (_match, prefix) => {
        redacted = true
        return `${prefix}${REDACTED}`
      },
    )
    text = replaced
  }
  if (text.length > MAX_EVIDENCE_CHARS) {
    text = `${text.slice(0, MAX_EVIDENCE_CHARS)}…`
    redacted = true
  }
  return { evidence: text, evidenceRedacted: redacted }
}

/**
 * 自检：一段文本里还有没有未打码的密钥形态。
 * @param {string} text 文本
 * @returns {string[]} 命中的形态描述
 */
export function findLeaks(text) {
  const found = []
  for (const pattern of VENDOR_TOKENS) {
    pattern.lastIndex = 0
    if (pattern.test(String(text ?? ''))) found.push(pattern.source)
  }
  return found
}
