/**
 * 公开 API：plugin.mjs、CLI 和别的程序复用同一套实现。
 * 只想用一段（比如只想要成本估算）就直接 import 对应的 mjs。
 */

export {
  ACTIONS,
  DEFAULT_OPTIONS,
  LIMITATIONS,
  TOOL_NAME,
  VERSION,
  FinetuneInputError,
  computeRunId,
  costAction,
  datasetAction,
  describeError,
  gateAction,
  hasDataset,
  normalizeOptions,
  planAction,
  runFinetuning,
} from './finetune.mjs'

export {
  DEFAULT_PRICING,
  DEFAULT_TIERS,
  PRICING_MODES,
  TIER_LABELS,
  UNKNOWN,
  costTier,
  costTiers,
  normalizeCostInput,
  normalizePricing,
  round6,
  tierMoney,
} from './cost.mjs'

export {
  DATASET_CHECKS,
  DEFAULT_DATASET_OPTIONS,
  auditDataset,
  canonicalText,
  findNearDuplicates,
  jaccard,
  normalizeDatasetOptions,
  normalizeSample,
  parseDataset,
  shingles,
} from './dataset.mjs'

export { DEFAULT_GATE_OPTIONS, GATE_VERDICTS, VERDICT_LABELS, evaluateGate, toPercent } from './gate.mjs'

export { DEFAULT_ACCEPTANCE, DEFAULT_HYPERPARAMS, buildChecklist, buildPlan } from './plan.mjs'

export { padDisplay, renderCost, renderDataset, renderGate, renderJson, renderPlan, renderText, thousands } from './format.mjs'
