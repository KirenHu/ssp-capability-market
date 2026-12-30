/**
 * 公开 API：插件、CLI、别的程序共用同一套实现。
 */

export {
  ACTIONS,
  EXPORT_FORMAT,
  VERSION,
  buildExport,
  loadSnapshot,
  snapshotAction,
  profileAction,
  diffAction,
  exportAction,
} from './actions.mjs'

export {
  SNAPSHOT_FORMAT,
  FULL_ROW_LIMIT,
  SAMPLE_EXTRA,
  SAMPLE_VALUES_PER_FIELD,
  SAMPLE_MAX_LENGTH,
  buildSnapshot,
  buildSnapshotFromText,
  snapshotFileName,
  isSnapshot,
  assertSnapshot,
} from './snapshot.mjs'

export { diffSnapshots, compareSamples, formatDelta, MAX_DRIFT_VALUES } from './diff.mjs'
export {
  VALUE_TYPES,
  classifyValue,
  profileField,
  formatType,
  sampleValues,
  truncateValue,
} from './types.mjs'
export { parseCsv, toCsv, stripBom } from './csv.mjs'
export { parseJsonl } from './jsonl.mjs'
export { DatasetInputError, ParseError, describeError } from './errors.mjs'
export {
  FORMATS,
  readTextFile,
  sha256Hex,
  canonicalJson,
  atomicWrite,
  detectFormat,
  deterministicSample,
  formatBytes,
} from './io.mjs'
export { renderText, renderJson } from './report.mjs'
