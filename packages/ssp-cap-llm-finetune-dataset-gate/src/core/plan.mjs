/**
 * 计划装配：把数据集快照、超参、三档成本、验收阈值拼成一份**可复现清单**。
 *
 * 为什么要 runId：一次微调的「身份」= 数据快照 + 超参 + 验收阈值 + 基座模型。
 * 这四样任何一样变了，它就是另一次实验——所以 runId 是它们的 sha256 前缀，
 * 同样的输入永远得到同样的 runId（可以据此判断「这次跑的和上次是不是同一个实验」）。
 */

import { createHash } from 'node:crypto'

/** 默认超参（写进计划，可被配置或调用参数覆盖）。 */
export const DEFAULT_HYPERPARAMS = Object.freeze({
  baseModel: '',
  epochs: 3,
  batchSize: 4,
  learningRate: 0.00002,
  loraRank: 16,
  seed: 42,
  cutoffLen: null,
})

/** 验收默认值。 */
export const DEFAULT_ACCEPTANCE = Object.freeze({
  metric: 'score',
  minImprovementPct: 2,
  maxRegressionPct: 0,
  evalN: null,
  evalSet: '',
})

/**
 * 保留 n 位小数。
 * @param {number} value 数值
 * @param {number} digits 位数
 * @returns {number} 结果
 */
function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 拼 runId：数据快照 + 超参 + 验收阈值 + 基座模型 的 sha256 前 12 位。
 * @param {object} parts 组成
 * @returns {string} runId
 */
export function computeRunId(parts) {
  const normalized = {
    dataset: parts.datasetSha ?? null,
    baseModel: parts.baseModel ?? '',
    epochs: parts.epochs ?? null,
    batchSize: parts.batchSize ?? null,
    learningRate: parts.learningRate ?? null,
    loraRank: parts.loraRank ?? null,
    seed: parts.seed ?? null,
    metric: parts.metric ?? '',
    minImprovementPct: parts.minImprovementPct ?? null,
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 12)
}

/**
 * 造可复现清单（每项都标 done / 缺什么）。
 * @param {object} params 参数
 * @returns {Array<object>} 清单
 */
export function buildChecklist(params) {
  const { datasetReport, costReport, hyperparams, acceptance, runId } = params
  const items = [
    {
      id: 'snapshot',
      label: '数据快照（sha256）',
      value: datasetReport?.snapshot?.sha256 ?? null,
      done: Boolean(datasetReport?.snapshot?.sha256),
      required: true,
      hint: '没有快照就说不清「这次训的到底是哪份数据」',
    },
    {
      id: 'count',
      label: '样本数 / 平均长度',
      value: datasetReport ? `${datasetReport.count} 条 / 粗估 ${datasetReport.stats?.approxTokens?.avg ?? 0} token` : null,
      done: Boolean(datasetReport),
      required: true,
      hint: '成本估算与可复现都依赖它',
    },
    {
      id: 'hyperparams',
      label: '超参（epochs / batch / lr / lora / seed）',
      value: `epochs=${hyperparams.epochs}, batch=${hyperparams.batchSize}, lr=${hyperparams.learningRate}, lora=${hyperparams.loraRank}, seed=${hyperparams.seed}`,
      done: true,
      required: true,
      hint: 'seed 固定才谈得上复现',
    },
    {
      id: 'baseModel',
      label: '基座模型',
      value: hyperparams.baseModel || null,
      done: Boolean(hyperparams.baseModel),
      required: true,
      hint: '不同基座的效果不可比，名字必须写死',
    },
    {
      id: 'pricing',
      label: '单价来源',
      value: costReport?.pricing?.configured ? `已配置（${costReport.pricing.mode}）` : 'unknown（没配单价）',
      done: Boolean(costReport?.pricing?.configured),
      required: false,
      hint: '没配单价时成本是 unknown，不是 0',
    },
    {
      id: 'acceptance',
      label: '验收阈值',
      value: `${acceptance.metric} 至少 +${acceptance.minImprovementPct} 个百分点（退步容忍 ${acceptance.maxRegressionPct}）`,
      done: true,
      required: true,
      hint: '阈值必须在训练前定，训练后改阈值等于自欺',
    },
    {
      id: 'evalSet',
      label: '评测集（与训练集不重叠）',
      value: acceptance.evalSet || null,
      done: Boolean(acceptance.evalSet),
      required: true,
      hint: '没有独立评测集，gate 的结论不可信',
    },
    {
      id: 'evalN',
      label: '评测样本数 n（用于算噪声带）',
      value: acceptance.evalN ?? null,
      done: acceptance.evalN !== null && acceptance.evalN !== undefined,
      required: false,
      hint: '给了 n 才能判断「涨的这点是真的还是噪声」',
    },
    {
      id: 'runId',
      label: 'runId（可复现身份）',
      value: runId,
      done: Boolean(runId),
      required: true,
      hint: '同样的数据 + 超参 + 阈值 → 同样的 runId',
    },
  ]
  return items
}

/**
 * 装配计划。
 * @param {object} params 参数
 * @returns {object} 计划报告
 */
export function buildPlan(params) {
  const {
    datasetReport = null,
    costReport = null,
    gateReport = null,
    hyperparams = {},
    acceptance = {},
    limitations = [],
  } = params

  const mergedHyper = { ...DEFAULT_HYPERPARAMS, ...hyperparams }
  const mergedAcceptance = { ...DEFAULT_ACCEPTANCE, ...acceptance }
  const runId = computeRunId({
    datasetSha: datasetReport?.snapshot?.sha256 ?? null,
    baseModel: mergedHyper.baseModel,
    epochs: mergedHyper.epochs,
    batchSize: mergedHyper.batchSize,
    learningRate: mergedHyper.learningRate,
    loraRank: mergedHyper.loraRank,
    seed: mergedHyper.seed,
    metric: mergedAcceptance.metric,
    minImprovementPct: mergedAcceptance.minImprovementPct,
  })
  const checklist = buildChecklist({ datasetReport, costReport, hyperparams: mergedHyper, acceptance: mergedAcceptance, runId })

  const blocking = []
  const warnings = []
  if (datasetReport && datasetReport.blocking?.length > 0) blocking.push(...datasetReport.blocking.map((id) => `dataset.${id}`))
  if (!datasetReport) warnings.push('dataset.not_provided')
  if (costReport && costReport.status === 'unknown') warnings.push('cost.unknown')
  if (gateReport && gateReport.pass === false) blocking.push('gate.failed')
  const missingRequired = checklist.filter((item) => item.required && !item.done).map((item) => item.id)
  if (missingRequired.length > 0) warnings.push(...missingRequired.map((id) => `checklist.${id}`))

  const ready = blocking.length === 0
  return {
    action: 'plan',
    ready,
    runId,
    summary: {
      samples: datasetReport?.count ?? null,
      avgTokens: datasetReport?.stats?.approxTokens?.avg ?? null,
      epochs: mergedHyper.epochs,
      costRecommended: costReport?.range?.recommended ?? null,
      currency: costReport?.currency ?? null,
      acceptance: `+${mergedAcceptance.minImprovementPct} 个百分点（退步容忍 ${mergedAcceptance.maxRegressionPct}）`,
    },
    hyperparams: mergedHyper,
    acceptance: mergedAcceptance,
    dataset: datasetReport
      ? {
          count: datasetReport.count,
          ok: datasetReport.ok,
          snapshot: datasetReport.snapshot,
          blocking: datasetReport.blocking,
          warnings: datasetReport.warnings,
          stats: datasetReport.stats,
        }
      : null,
    cost: costReport
      ? {
          status: costReport.status,
          currency: costReport.currency,
          pricing: costReport.pricing,
          range: costReport.range,
          tiers: costReport.tiers,
        }
      : null,
    gate: gateReport ?? null,
    checklist,
    blocking,
    warnings,
    notes: [
      ready
        ? '计划就绪：数据集体检没有阻断项。**训练本身不由本包执行**——把这份计划（含 runId 与快照 sha256）交给外部平台或训练脚本'
        : `还不能开训：${blocking.join(' / ') || '见 blocking/warnings'}`,
      '验收阈值在训练前就写进 runId，训练后再改阈值就等于换了一次实验（runId 会变）',
      '成本三档是估算，真实账单以平台为准；单价没配时钱是 unknown',
    ],
    limitations,
  }
}

export { round }
