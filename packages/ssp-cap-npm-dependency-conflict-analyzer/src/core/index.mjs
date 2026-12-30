/**
 * 公开 API：plugin.mjs、CLI、别人的程序共用同一套实现。
 * 想只用某一段（比如只判 peer）就直接 import 对应的 mjs。
 */

export { runAction, VERSION, ACTIONS, LIMITATIONS, isBroadRoot } from './report.mjs'

export {
  analyze,
  actionWhy,
  actionDupes,
  actionConflicts,
  actionFixPlan,
  buildEdges,
  resolvePeers,
  uniqueInstances,
  diffLock,
} from './actions.mjs'

export {
  scanProject,
  readManifest,
  parseNpmLock,
  readLockfile,
  detectPackageManager,
  resolvePackageFrom,
  DEFAULT_LIMITS,
  maxDepthOf,
} from './scan.mjs'

export {
  parseVersion,
  compareVersions,
  satisfies,
  classifyRange,
  findCommonVersion,
} from './version.mjs'

export { renderReport, renderJson, humanBytes } from './format.mjs'

export { PkgError, PkgInputError, describeError } from './errors.mjs'
