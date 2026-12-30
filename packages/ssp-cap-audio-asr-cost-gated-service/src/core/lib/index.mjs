/**
 * 公开 API：plugin.mjs、CLI 和别的程序复用同一套实现。
 * 只想用一段（比如只想要时长探测）就直接 import 对应的 mjs。
 */

export {
  DEFAULT_OPTIONS,
  LIMITATIONS,
  TOOL_NAME,
  TranscribeInputError,
  VERSION,
  buildEstimate,
  describeError,
  estimateJob,
  gate,
  inspectInput,
  joinSegmentsText,
  mergeSegments,
  normalizeInput,
  normalizeOptions,
  transcribe,
} from './transcribe.mjs'

export {
  DEFAULT_PRICES,
  EPSILON,
  PRICE_UNIT,
  describePriceTable,
  estimateUsd,
  money,
  resolvePrice,
  roundUsd,
} from './pricing.mjs'

export {
  ProviderError,
  createFakeProvider,
  createOpenAICompatibleProvider,
  guessMime,
  normalizeBaseUrl,
  normalizeProviderPayload,
  resolveProvider,
} from './providers.mjs'

export {
  parseMpegFrame,
  probeBuffer,
  probeMp3,
  probeMp4,
  probePath,
  probeWav,
  skipId3v2,
  sniffFormat,
} from './probe.mjs'

export {
  clock,
  formatBytes,
  formatDuration,
  gateLine,
  mediaLines,
  padDisplay,
  renderJson,
  renderSrt,
  renderText,
  srtClock,
  usageBar,
} from './format.mjs'
