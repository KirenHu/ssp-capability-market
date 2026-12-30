/**
 * 公开 API：plugin.mjs、CLI 与别的程序共用这一套实现。
 */

export { VERSION } from './version.mjs'
export { ContainerError, describeError } from './errors.mjs'
export { fingerprint, findLeaks, maskEvidence, REDACTED, secretValueOf } from './mask.mjs'
export { INSTRUCTIONS, LAYER_INSTRUCTIONS, instructionsOf, parseDockerfile, parseFromArgs, stageAt } from './parse.mjs'
export { RULES, RULE_IDS, RULE_SET_VERSION, SEVERITY_ORDER, SEVERITY_RANK, describeRule, findRule, listRules } from './rules.mjs'
export { IGNORE_FILE_NAME, parseIgnoreFile, parseInlineDirectives, readIgnoreFile, suppressionOf } from './suppress.mjs'
export {
  BASE_IMAGES,
  DEFAULT_BUDGET_BYTES,
  PACKAGE_TABLE,
  TABLE_SOURCE_DATE,
  TOLERANCE_PCT,
  estimateLayers,
  estimateSize,
  lookupBase,
  parseInstallCommands,
  patternToRegExp,
  readDockerignore,
} from './size.mjs'
export {
  ACTIONS,
  BIG_DIRECTORIES,
  LIMITATIONS,
  baseReport,
  budgetReport,
  contextReport,
  explainReport,
  formatBytes,
  lintReport,
  resolveDockerfile,
  runAction,
} from './engine.mjs'
export { padDisplay, renderJson, renderText } from './format.mjs'
