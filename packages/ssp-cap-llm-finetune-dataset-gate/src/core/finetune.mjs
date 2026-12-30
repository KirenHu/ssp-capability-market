/**
 * 微调流水线的「计划与闸」：四个动作 plan / cost / dataset / gate。
 *
 * **本包到计划与验收为止**：它不训练模型、不联网、不装依赖。
 * 它负责的是「花这笔钱之前该算清的账」和「训完之后该不该认」：
 *   - dataset：这份数据到底能不能用（六项体检 + 快照）；
 *   - cost：最省 / 推荐 / 保守三档花多少（每档假设写清，单价读不到就 unknown）；
 *   - gate：训前训后两组分数，改进 / 持平 / 退步，不达标就 fail；
 *   - plan：把上面三样 + 超参 + 可复现清单拼成一份能交给外部平台的计划。
 *
 * 一个统一入口 `runFinetuning({ action, ... })`，CLI 与工具都走它，保证两条入口同源。
 */

import { DEFAULT_TIERS, costTiers, normalizeCostInput, normalizePricing } from './cost.mjs'
import { DEFAULT_DATASET_OPTIONS, auditDataset, parseDataset } from './dataset.mjs'
import { DEFAULT_GATE_OPTIONS, evaluateGate } from './gate.mjs'
import { DEFAULT_ACCEPTANCE, DEFAULT_HYPERPARAMS, buildPlan, computeRunId } from './plan.mjs'

/** 包版本（报告里带出来，便于对齐 issue）。 */
export const VERSION = '0.1.0'

/** 工具名（包名 / patch id / 命名清单 / 这里四处同名）。 */
export const TOOL_NAME = 'llm_finetune_gate'

/** 四个动作。 */
export const ACTIONS = Object.freeze(['plan', 'cost', 'dataset', 'gate'])

/** 已知局限（每次结果都带上，不写在脚注里）。 */
export const LIMITATIONS = Object.freeze([
  '不训练模型：没有训练循环、没有网络请求、不装任何依赖——本包到「计划与验收」为止，训练由调用方或外部平台执行。',
  'token 数是粗估（字符 ÷ charsPerToken，默认 2.5），不是 tokenizer 的精确计数；抠精确值要用对应模型的分词器。',
  '成本只按本地配置的单价算，不查任何平台报价、不读余额；单价没配就标 unknown，绝不填 0。',
  '三档成本（最省 / 推荐 / 保守）是「三套假设」，不是平台承诺；真实账单以平台为准，且不含上传/存储/排队费用。',
  '近似重复用 shingle + Jaccard 粗判（默认只比较前 400 条），能发现模板化灌水，不等于学术级去重。',
  'gate 的结论完全取决于你给的分数与评测样本数；没给 n 就算不出噪声带，只能按数字比。',
  '快照 sha256 只证明「这份数据没变」，不证明数据干净或标注正确；重复率与标签检查才是质量那一层。',
])

/** 默认选项。 */
export const DEFAULT_OPTIONS = Object.freeze({
  epochs: DEFAULT_HYPERPARAMS.epochs,
  batchSize: DEFAULT_HYPERPARAMS.batchSize,
  learningRate: DEFAULT_HYPERPARAMS.learningRate,
  loraRank: DEFAULT_HYPERPARAMS.loraRank,
  seed: DEFAULT_HYPERPARAMS.seed,
  baseModel: DEFAULT_HYPERPARAMS.baseModel,
  avgTokens: 400,
  evalSamples: 0,
  evalRuns: 1,
  pricing: null,
  tiers: DEFAULT_TIERS,
  dataset: DEFAULT_DATASET_OPTIONS,
  gate: DEFAULT_GATE_OPTIONS,
  acceptance: DEFAULT_ACCEPTANCE,
})

/** 输入/参数错误（与「体检有阻断」「gate 不达标」区分：这类才抛）。 */
export class FinetuneInputError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string}} [init] 附加提示
   */
  constructor(code, message, init = {}) {
    super(message)
    this.name = 'FinetuneInputError'
    this.code = code
    this.hint = init.hint
  }
}

/**
 * 把任意异常整理成给人看的结构（CLI 与工具共用）。
 * @param {unknown} error 任意异常
 * @returns {{code:string,message:string,hint?:string}} 结构化错误
 */
export function describeError(error) {
  if (error instanceof FinetuneInputError) return { code: error.code, message: error.message, hint: error.hint }
  if (error && typeof error === 'object' && typeof error.code === 'string') {
    return { code: error.code, message: error instanceof Error ? error.message : String(error) }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 取第一个有值的字段。
 * @param {object} raw 对象
 * @param {string[]} names 候选
 * @returns {unknown} 值
 */
function pick(raw, names) {
  for (const name of names) {
    if (raw && raw[name] !== undefined && raw[name] !== null) return raw[name]
  }
  return undefined
}

/**
 * 规整选项：默认值 + 配置，字段级覆盖。
 * @param {object} [raw] 原始选项
 * @returns {object} 规整后的选项（pricing 已规整为对象）
 */
export function normalizeOptions(raw = {}) {
  const options = {
    ...DEFAULT_OPTIONS,
    epochs: Number(raw.epochs ?? DEFAULT_OPTIONS.epochs),
    batchSize: Number(raw.batchSize ?? DEFAULT_OPTIONS.batchSize),
    learningRate: Number(raw.learningRate ?? DEFAULT_OPTIONS.learningRate),
    loraRank: Number(raw.loraRank ?? DEFAULT_OPTIONS.loraRank),
    seed: Number(raw.seed ?? DEFAULT_OPTIONS.seed),
    baseModel: String(raw.baseModel ?? DEFAULT_OPTIONS.baseModel ?? ''),
    avgTokens: Number(raw.avgTokens ?? DEFAULT_OPTIONS.avgTokens),
    evalSamples: Number(raw.evalSamples ?? DEFAULT_OPTIONS.evalSamples),
    evalRuns: Number(raw.evalRuns ?? DEFAULT_OPTIONS.evalRuns),
    tiers: { ...DEFAULT_TIERS, ...(raw.tiers && typeof raw.tiers === 'object' ? raw.tiers : {}) },
    dataset: { ...DEFAULT_DATASET_OPTIONS, ...(raw.dataset && typeof raw.dataset === 'object' ? raw.dataset : {}) },
    gate: { ...DEFAULT_GATE_OPTIONS, ...(raw.gate && typeof raw.gate === 'object' ? raw.gate : {}) },
    acceptance: { ...DEFAULT_ACCEPTANCE, ...(raw.acceptance && typeof raw.acceptance === 'object' ? raw.acceptance : {}) },
    pricing: raw.pricing ?? null,
  }
  for (const key of ['epochs', 'batchSize', 'loraRank']) {
    if (!Number.isFinite(options[key]) || options[key] < 0) {
      throw new FinetuneInputError('invalid_option', `${key} 必须是非负数字，收到 ${JSON.stringify(raw[key])}`)
    }
  }
  if (!Number.isFinite(options.learningRate) || options.learningRate <= 0) {
    throw new FinetuneInputError('invalid_option', `learningRate 必须是正数，收到 ${JSON.stringify(raw.learningRate)}`)
  }
  return options
}

/**
 * 判断参数里是否带了数据集（数组 / 文件 / 文本）。
 * @param {object} args 参数
 * @returns {boolean} 是否带数据集
 */
export function hasDataset(args = {}) {
  return Array.isArray(args.samples) || args.samplesArray !== undefined && Array.isArray(args.samplesArray) || typeof args.file === 'string' || typeof args.dataset === 'string' || typeof args.text === 'string'
}

/**
 * 读数据集（有就解析，没有返回 null）。
 * @param {object} args 参数
 * @returns {object|null} 解析结果
 */
function readDataset(args) {
  if (!hasDataset(args)) return null
  const input = Array.isArray(args.samples) ? { samples: args.samples } : args
  return parseDataset(input)
}

/**
 * 动作：dataset —— 六项体检 + 快照。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 体检报告
 */
export function datasetAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions(rawOptions)
  const parsed = readDataset(args)
  if (!parsed) {
    throw new FinetuneInputError('missing_input', 'dataset 需要 samples（样本数组）、file（JSONL / JSON 路径）或 dataset（内联 JSONL）', {
      hint: '例如 { action: "dataset", file: "./train.jsonl" }',
    })
  }
  const report = auditDataset(parsed, { ...options.dataset, ...(args.datasetOptions ?? {}) })
  return {
    ...report,
    tool: TOOL_NAME,
    version: VERSION,
    limitations: [...LIMITATIONS],
  }
}

/**
 * 动作：cost —— 训练 token 与三档成本。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 成本报告
 */
export function costAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions(rawOptions)
  const pricing = normalizePricing(args.pricing ?? options.pricing ?? {})
  const base = normalizeCostInput(args, {
    samples: args.samplesCount ?? options.samples ?? 0,
    avgTokens: options.avgTokens,
    epochs: options.epochs,
    evalSamples: options.evalSamples,
    evalRuns: options.evalRuns,
  })
  if (base.samples <= 0) {
    throw new FinetuneInputError('missing_samples', 'cost 需要 samples（训练样本数，> 0）才能算 token', {
      hint: '例如 { action: "cost", samples: 500, avgTokens: 400, epochs: 3 }',
    })
  }
  const report = costTiers({ base, pricing, tiers: { ...options.tiers, ...(args.tiers ?? {}) } })
  return {
    action: 'cost',
    tool: TOOL_NAME,
    version: VERSION,
    ...report,
    formula: 'trainTokens = samples × avgTokens × epochs（× 模板余量）',
    notes: [...report.notes, '训练 token 与实际模型分词结果会有偏差；预算留 20–30% 余量（保守档已含）'],
    limitations: [...LIMITATIONS],
  }
}

/**
 * 动作：gate —— 训练前后对比的验收闸门。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 闸门报告
 */
export function gateAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions(rawOptions)
  const before = pick(args, ['before', 'beforePct', 'beforeScore'])
  const after = pick(args, ['after', 'afterPct', 'afterScore'])
  if (before === undefined || after === undefined) {
    throw new FinetuneInputError('missing_input', 'gate 需要 before 与 after 两组评测分数（百分点或 0–1 比例）', {
      hint: '例如 { action: "gate", before: 72.5, after: 75.1, metric: "accuracy", n: 500 }',
    })
  }
  const report = evaluateGate(
    {
      before,
      after,
      n: args.n ?? args.evalN,
      nBefore: args.nBefore,
      nAfter: args.nAfter,
      metric: args.metric,
      minImprovementPct: args.minImprovementPct ?? options.gate.minImprovementPct,
      maxRegressionPct: args.maxRegressionPct ?? options.gate.maxRegressionPct,
    },
    options.gate,
  )
  return {
    ...report,
    tool: TOOL_NAME,
    version: VERSION,
    limitations: [...LIMITATIONS],
  }
}

/**
 * 动作：plan —— 把数据集 / 成本 / 验收 / 超参拼成一份可复现计划。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 计划
 */
export function planAction(args = {}, rawOptions = {}) {
  const options = normalizeOptions(rawOptions)
  const parsed = readDataset(args)
  const datasetReport = parsed
    ? { ...auditDataset(parsed, { ...options.dataset, ...(args.datasetOptions ?? {}) }), tool: TOOL_NAME, version: VERSION }
    : null

  const samplesCount = datasetReport
    ? datasetReport.count
    : Number(pick(args, ['samplesCount', 'samples', 'count']) ?? options.samples ?? 0)
  const avgTokens = datasetReport?.stats?.approxTokens?.avg ?? Number(pick(args, ['avgTokens']) ?? options.avgTokens)

  let costReport = null
  if (samplesCount > 0) {
    const pricing = normalizePricing(args.pricing ?? options.pricing ?? {})
    const base = normalizeCostInput(
      { samples: samplesCount, avgTokens, epochs: args.epochs ?? options.epochs, evalSamples: args.evalSamples ?? options.evalSamples, evalRuns: args.evalRuns ?? options.evalRuns, evalAvgTokens: args.evalAvgTokens },
      { epochs: options.epochs, avgTokens, evalSamples: options.evalSamples, evalRuns: options.evalRuns },
    )
    costReport = costTiers({ base, pricing, tiers: { ...options.tiers, ...(args.tiers ?? {}) } })
  }

  const gateReport = (() => {
    const before = pick(args, ['before', 'beforePct'])
    const after = pick(args, ['after', 'afterPct'])
    if (before === undefined || after === undefined) return null
    return evaluateGate(
      {
        before,
        after,
        n: args.n ?? args.evalN,
        metric: args.metric,
        minImprovementPct: args.minImprovementPct ?? options.gate.minImprovementPct,
        maxRegressionPct: args.maxRegressionPct ?? options.gate.maxRegressionPct,
      },
      options.gate,
    )
  })()

  const hyperparams = {
    baseModel: String(args.baseModel ?? options.baseModel ?? ''),
    epochs: Number(args.epochs ?? options.epochs),
    batchSize: Number(args.batchSize ?? options.batchSize),
    learningRate: Number(args.learningRate ?? options.learningRate),
    loraRank: Number(args.loraRank ?? options.loraRank),
    seed: Number(args.seed ?? options.seed),
    cutoffLen: args.cutoffLen ?? DEFAULT_HYPERPARAMS.cutoffLen,
  }
  const acceptance = {
    metric: String(args.metric ?? options.acceptance.metric ?? 'score'),
    minImprovementPct: Number(args.minImprovementPct ?? options.gate.minImprovementPct ?? options.acceptance.minImprovementPct),
    maxRegressionPct: Number(args.maxRegressionPct ?? options.gate.maxRegressionPct ?? options.acceptance.maxRegressionPct),
    evalN: args.evalN ?? args.n ?? options.acceptance.evalN ?? null,
    evalSet: String(args.evalSet ?? options.acceptance.evalSet ?? ''),
  }

  const plan = buildPlan({
    datasetReport,
    costReport,
    gateReport,
    hyperparams,
    acceptance,
    limitations: [...LIMITATIONS],
  })

  const notes = [...plan.notes]
  if (!datasetReport) notes.push('没给数据集：跳过六项体检，只算成本与验收——体检缺失时 ready 只能到「预警」这一级')
  if (datasetReport && datasetReport.blocking.length > 0) notes.push(`数据集阻断项：${datasetReport.blocking.join(' / ')}`)
  if (costReport && costReport.status === 'unknown') notes.push('成本 unknown：没配单价（token 数照给），别拿 0 当预算')
  if (gateReport) notes.push(`gate 已按你给的分判定：${gateReport.verdictLabel}（${gateReport.pass ? '通过' : '不通过'}）`)

  return {
    ...plan,
    tool: TOOL_NAME,
    version: VERSION,
    runId: plan.runId,
    checks: {
      datasetOk: datasetReport ? datasetReport.ok : null,
      costKnown: costReport ? costReport.status === 'ok' : false,
      gatePass: gateReport ? gateReport.pass : null,
    },
    notes,
  }
}

/**
 * 统一入口：按 action 分发。
 * @param {object} args 参数
 * @param {object} [rawOptions] 选项
 * @returns {object} 结果
 */
export function runFinetuning(args = {}, rawOptions = {}) {
  const action = String(args.action ?? '').trim()
  if (action === '') {
    throw new FinetuneInputError('missing_action', `需要 action：${ACTIONS.join(' / ')}`, {
      hint: '例如 { action: "dataset", file: "./train.jsonl" }',
    })
  }
  if (!ACTIONS.includes(action)) {
    throw new FinetuneInputError('unknown_action', `未知 action ${JSON.stringify(action)}：只支持 ${ACTIONS.join(' / ')}`)
  }
  if (action === 'dataset') return datasetAction(args, rawOptions)
  if (action === 'cost') return costAction(args, rawOptions)
  if (action === 'gate') return gateAction(args, rawOptions)
  return planAction(args, rawOptions)
}

export { computeRunId }
