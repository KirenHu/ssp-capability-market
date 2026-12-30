/**
 * 公开 API：插件、CLI 和其它程序都从这里（或直接 import 对应子模块）取能力。
 */

export { runAction, VERSION, TOOL_NAME, ACTIONS, DEFAULTS, GUARANTEES, LIMITATIONS, MODELS, LOW_SAMPLE_THRESHOLD } from './report.mjs'
export { buildLink, parseLink, shortRef, UTM_KEYS, REF_KEY, REF_CODE_LENGTH } from './utm.mjs'
export { parseJsonLines, extractRecords, detectType, normalizeEvents } from './events.mjs'
export { buildReport, aggregateChannels, attributeOne, buildClickIndex, channelOf, computeMetrics, normalizeWindowDays, DEFAULT_WINDOW_DAYS } from './attribute.mjs'
export { buildCompare, diffMetric, signed } from './compare.mjs'
export { parseTimestamp, isoOrNull, daysBetween, DAY_MS } from './time.mjs'
export { AffiliateError, AffiliateInputError, describeError } from './errors.mjs'
export { renderResult, renderJson, num, padDisplay } from './format.mjs'
