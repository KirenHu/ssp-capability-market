// lib/core.mjs — 零外部宿主依赖的纯核心导出（ssp-pii-dlp/core）。

export { createStripper } from './strip.mjs'
export { maskMessages, maskContentBlocks } from './mask.mjs'
export {
  AUDIT_DISCLAIMER,
  STATE_SECRET_WARNING,
  fingerprintOf,
  redactPreview,
  scanText,
  scanOoxmlBuffer,
  scanFile,
  verifyPostMask,
  createBaseline,
  extractBoundedZipEntries,
} from './audit.mjs'
export {
  isValidChinaIdCard,
  isValidLuhn,
  isValidUscc,
  shannonEntropy,
  isAnchoredHighEntropySecret,
  encryptVaultEntry,
  decryptVaultEntry,
  isBaselineRuleOverridable,
  isOutboundDetokenizeBlocked,
} from './cn-validators.mjs'
