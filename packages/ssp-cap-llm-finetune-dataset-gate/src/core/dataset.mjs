/**
 * 数据集体检：**六项，每项给数字 + 是否阻断 + 怎么修**。
 *
 * 1. `count`        样本数（低于平台下限就阻断——很多平台要求 ≥10 条才能开训）；
 * 2. `length`       长度分布（min / p50 / p90 / max，字符与**粗估 token** 都给）；
 * 3. `duplicates`   重复率 = 完全重复 ∪ 近似重复（shingle + Jaccard），**> 30% 判阻断**；
 * 4. `empty`        空样本（去空白后没内容）；
 * 5. `overlong`     超长样本（粗估 token 超模型上下文）；
 * 6. `labelMissing` 标签缺失（SFT 没有监督目标就没法训）。
 *
 * 诚实原则：
 * - token 是**粗估**：`字符数 ÷ charsPerToken`（默认 2.5，中英混排的经验值），
 *   报告里明写「精确 token 数要用对应模型的 tokenizer」，绝不假装是精确值；
 * - 近似重复只比较前 `maxCompareSamples` 条（默认 400，超出会写明「只比较了前 N 条」），
 *   目的是发现「模板化灌水」，不是学术级去重；
 * - 每项阈值都可在配置里改，改完报告会照实写当前阈值。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** 六项检查的稳定 id。 */
export const DATASET_CHECKS = Object.freeze(['count', 'length', 'duplicates', 'empty', 'overlong', 'labelMissing'])

/** 默认体检阈值。 */
export const DEFAULT_DATASET_OPTIONS = Object.freeze({
  minSamples: 10,
  duplicateBlockRate: 0.3,
  shingleSize: 3,
  nearDuplicateThreshold: 0.8,
  emptyBlockRate: 0.05,
  maxSampleTokens: 4096,
  overlongBlockRate: 0.05,
  charsPerToken: 2.5,
  maxCompareSamples: 400,
  // 太短的样本（shingle 数少于它）不参与近似重复比较：短句本来就容易撞，判重复没有信息量
  minShingles: 8,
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
 * 规整体检阈值。
 * @param {object} [raw] 原始配置
 * @returns {object} 规整后的阈值
 */
export function normalizeDatasetOptions(raw = {}) {
  const options = { ...DEFAULT_DATASET_OPTIONS }
  for (const key of Object.keys(DEFAULT_DATASET_OPTIONS)) {
    const value = raw?.[key]
    if (value === undefined || value === null || value === '') continue
    const number = Number(value)
    if (!Number.isFinite(number) || number < 0) {
      const error = new Error(`dataset.${key} 必须是非负数，收到 ${JSON.stringify(value)}`)
      error.code = 'invalid_option'
      throw error
    }
    options[key] = number
  }
  if (options.shingleSize < 1) {
    const error = new Error('dataset.shingleSize 必须 ≥ 1')
    error.code = 'invalid_option'
    throw error
  }
  return options
}

/**
 * 取第一个有值的字段。
 * @param {object} raw 对象
 * @param {string[]} names 候选字段
 * @returns {unknown} 值
 */
function pick(raw, names) {
  for (const name of names) {
    if (raw && raw[name] !== undefined && raw[name] !== null) return raw[name]
  }
  return undefined
}

/**
 * 从一条原始样本里抽出「正文」与「标签」。
 *
 * 支持三种常见格式：
 * - `messages: [{role, content}]`（取最后一条 assistant 作标签）
 * - `prompt` + `completion`（或 input/output）
 * - `text` + `label`（或纯字符串）
 * @param {unknown} raw 原始样本
 * @param {number} index 序号（0 起）
 * @returns {{index:number, text:string, label:string|null, format:string, formatError:boolean}} 规整后的样本
 */
export function normalizeSample(raw, index = 0) {
  if (typeof raw === 'string') {
    return { index, text: raw, label: null, format: 'string', formatError: false }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { index, text: raw === null || raw === undefined ? '' : JSON.stringify(raw), label: null, format: 'invalid', formatError: true }
  }
  const messages = pick(raw, ['messages', 'conversation', '对话'])
  if (Array.isArray(messages)) {
    const texts = []
    let label = null
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue
      const role = String(message.role ?? message.from ?? '').toLowerCase()
      const content = typeof message.content === 'string' ? message.content : typeof message.text === 'string' ? message.text : ''
      if (content === '') continue
      texts.push(content)
      if (role === 'assistant' || role === 'gpt' || role === 'ai') label = content
    }
    return { index, text: texts.join('\n'), label, format: 'messages', formatError: false }
  }
  const prompt = pick(raw, ['prompt', 'input', 'question', 'instruction', '提示', '输入'])
  const completion = pick(raw, ['completion', 'output', 'answer', 'response', '回答', '输出'])
  if (prompt !== undefined || completion !== undefined) {
    const promptText = prompt === undefined ? '' : String(prompt)
    const completionText = completion === undefined ? null : String(completion)
    return {
      index,
      text: completionText === null ? promptText : `${promptText}\n${completionText}`,
      label: completionText,
      format: 'prompt-completion',
      formatError: false,
    }
  }
  const text = pick(raw, ['text', 'content', 'body', '正文'])
  if (text !== undefined) {
    const label = pick(raw, ['label', 'target', 'answer', '标签'])
    return { index, text: String(text), label: label === undefined ? null : String(label), format: 'text', formatError: false }
  }
  return { index, text: JSON.stringify(raw), label: null, format: 'unknown', formatError: true }
}

/**
 * 解析数据集输入：`samples` 数组、`file`（JSONL / JSON 数组）或 `text`（内联 JSONL）。
 * @param {object} args 参数
 * @returns {{samples:Array<object>, format:string, label:string, rawCount:number, parseErrors:Array<object>}} 解析结果
 */
export function parseDataset(args = {}) {
  let list = null
  let format = 'inline'
  let label = '(内联样本)'
  const parseErrors = []

  if (Array.isArray(args.samples)) {
    list = args.samples
  } else if (typeof args.dataset === 'string') {
    list = parseText(args.dataset, parseErrors)
    format = detectTextFormat(args.dataset)
    label = '(内联文本)'
  } else if (typeof args.text === 'string') {
    list = parseText(args.text, parseErrors)
    format = detectTextFormat(args.text)
    label = '(内联文本)'
  } else if (typeof args.file === 'string') {
    let content
    try {
      content = readFileSync(args.file, 'utf8')
    } catch (error) {
      const failure = new Error(`读不到数据集文件 ${args.file}：${error?.code ?? error?.message ?? error}`)
      failure.code = 'file_not_found'
      throw failure
    }
    format = detectTextFormat(content)
    label = args.file
    list = parseText(content, parseErrors)
  } else {
    const error = new Error('需要 samples（样本数组）、file（JSONL / JSON 路径）或 text（内联 JSONL）')
    error.code = 'missing_input'
    throw error
  }

  const samples = list.map((item, index) => normalizeSample(item, index))
  return { samples, format, label, rawCount: list.length, parseErrors }
}

/**
 * 判断文本是 JSON 数组还是 JSONL。
 * @param {string} text 文本
 * @returns {'json-array'|'jsonl'} 格式
 */
function detectTextFormat(text) {
  const trimmed = String(text ?? '').trim()
  return trimmed.startsWith('[') ? 'json-array' : 'jsonl'
}

/**
 * 解析 JSON 数组或 JSONL（空行跳过，坏行记进 parseErrors 并跳过）。
 * @param {string} text 文本
 * @param {Array<object>} parseErrors 错误收集器
 * @returns {Array<unknown>} 样本数组
 */
function parseText(text, parseErrors) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (!Array.isArray(parsed)) throw new Error('顶层不是数组')
      return parsed
    } catch (error) {
      parseErrors.push({ line: 1, reason: `整体不是合法 JSON 数组：${error?.message ?? error}` })
      return []
    }
  }
  const out = []
  trimmed.split('\n').forEach((line, index) => {
    const row = line.trim()
    if (row === '') return
    try {
      out.push(JSON.parse(row))
    } catch (error) {
      parseErrors.push({ line: index + 1, reason: `第 ${index + 1} 行不是合法 JSON：${error?.message ?? error}` })
    }
  })
  return out
}

/**
 * 把文本规整成可比较的形式（小写、压空白）。
 * @param {string} text 文本
 * @returns {string} 规整文本
 */
export function canonicalText(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * 造 shingle 集合（按字符切，用于近似重复粗判）。
 * @param {string} text 文本
 * @param {number} size shingle 大小
 * @returns {Set<string>} shingle 集合
 */
export function shingles(text, size = 3) {
  const canonical = canonicalText(text)
  const chars = [...canonical]
  const set = new Set()
  if (chars.length === 0) return set
  if (chars.length <= size) {
    set.add(canonical)
    return set
  }
  for (let index = 0; index + size <= chars.length; index += 1) {
    set.add(chars.slice(index, index + size).join(''))
  }
  return set
}

/**
 * Jaccard 相似度。
 * @param {Set<string>} a 集合甲
 * @param {Set<string>} b 集合乙
 * @returns {number} 0–1
 */
export function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 1
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of small) if (large.has(item)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * 找近似重复对（shingle 倒排索引 + Jaccard 阈值）。
 * @param {Array<object>} samples 规整样本
 * @param {object} options 阈值
 * @returns {{pairs:Array<object>, compared:number, capped:boolean}} 结果
 */
export function findNearDuplicates(samples, options) {
  const size = options.shingleSize
  const threshold = options.nearDuplicateThreshold
  const limit = Math.max(2, Math.floor(options.maxCompareSamples))
  const subset = samples.filter((sample) => canonicalText(sample.text) !== '').slice(0, limit)
  const capped = samples.filter((sample) => canonicalText(sample.text) !== '').length > subset.length

  const sets = subset.map((sample) => shingles(sample.text, size))
  const minShingles = Math.max(1, Math.floor(options.minShingles ?? 8))
  const index = new Map()
  sets.forEach((set, position) => {
    for (const shingle of set) {
      const bucket = index.get(shingle)
      if (bucket) bucket.push(position)
      else index.set(shingle, [position])
    }
  })

  const sharedCount = new Map()
  for (const bucket of index.values()) {
    if (bucket.length < 2 || bucket.length > 200) continue
    for (let left = 0; left < bucket.length; left += 1) {
      for (let right = left + 1; right < bucket.length; right += 1) {
        const key = `${bucket[left]}|${bucket[right]}`
        sharedCount.set(key, (sharedCount.get(key) ?? 0) + 1)
      }
    }
  }

  const pairs = []
  for (const [key, shared] of sharedCount) {
    if (shared < 2) continue
    const [left, right] = key.split('|').map(Number)
    const minSize = Math.min(sets[left].size, sets[right].size)
    if (minSize < minShingles) continue
    if (shared < threshold * minSize) continue
    const similarity = jaccard(sets[left], sets[right])
    if (similarity >= threshold) {
      pairs.push({ a: subset[left].index, b: subset[right].index, similarity: round(similarity, 3) })
    }
  }
  pairs.sort((one, other) => other.similarity - one.similarity)
  return { pairs, compared: subset.length, capped }
}

/**
 * 算分位数（线性插值，够用即可）。
 * @param {number[]} values 已排序数组
 * @param {number} ratio 0–1
 * @returns {number} 分位值
 */
function quantile(values, ratio) {
  if (values.length === 0) return 0
  if (values.length === 1) return values[0]
  const position = (values.length - 1) * ratio
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return values[lower]
  return values[lower] + (values[upper] - values[lower]) * (position - lower)
}

/**
 * 做六项体检，返回报告（含快照与阻断结论）。
 * @param {object} parsed parseDataset 的结果
 * @param {object} [rawOptions] 阈值覆盖
 * @returns {object} 体检报告
 */
export function auditDataset(parsed, rawOptions = {}) {
  const options = normalizeDatasetOptions(rawOptions)
  const samples = parsed.samples
  const total = samples.length
  const checks = []

  // —— 1) 数量 ——
  const countBlocking = total < options.minSamples
  checks.push({
    id: 'count',
    label: '样本数',
    value: total,
    unit: '条',
    threshold: `≥ ${options.minSamples} 条`,
    pass: !countBlocking,
    blocking: countBlocking,
    message: `${total} 条样本${countBlocking ? `（低于 ${options.minSamples} 条的下限）` : ''}`,
    advice: countBlocking ? `至少凑到 ${options.minSamples} 条，常见做法是先标 100–300 条再谈效果` : null,
  })

  // —— 2) 长度分布 ——
  const charLengths = samples.map((sample) => [...String(sample.text ?? '')].length).sort((a, b) => a - b)
  const approxTokens = samples.map((sample) => Math.ceil([...String(sample.text ?? '')].length / options.charsPerToken))
  const tokenSorted = [...approxTokens].sort((a, b) => a - b)
  const lengthInfo = {
    chars: {
      min: charLengths[0] ?? 0,
      p50: Math.round(quantile(charLengths, 0.5)),
      p90: Math.round(quantile(charLengths, 0.9)),
      max: charLengths[charLengths.length - 1] ?? 0,
      avg: total === 0 ? 0 : Math.round(charLengths.reduce((sum, value) => sum + value, 0) / total),
    },
    approxTokens: {
      min: tokenSorted[0] ?? 0,
      p50: Math.round(quantile(tokenSorted, 0.5)),
      p90: Math.round(quantile(tokenSorted, 0.9)),
      max: tokenSorted[tokenSorted.length - 1] ?? 0,
      avg: total === 0 ? 0 : Math.round(approxTokens.reduce((sum, value) => sum + value, 0) / total),
      estimator: `字符 ÷ ${options.charsPerToken}（粗估；精确值要用对应模型的 tokenizer）`,
    },
  }
  checks.push({
    id: 'length',
    label: '长度分布',
    value: lengthInfo,
    unit: '字符 / 粗估 token',
    threshold: `用 avg 做成本估算；p90 ≤ ${options.maxSampleTokens} token 更稳`,
    pass: lengthInfo.approxTokens.p90 <= options.maxSampleTokens,
    blocking: false,
    message: `字符 p50 ${lengthInfo.chars.p50} / p90 ${lengthInfo.chars.p90} / max ${lengthInfo.chars.max}；粗估 token p50 ${lengthInfo.approxTokens.p50} / p90 ${lengthInfo.approxTokens.p90} / max ${lengthInfo.approxTokens.max}`,
    advice: lengthInfo.approxTokens.p90 > options.maxSampleTokens
      ? `p90 已经超过 ${options.maxSampleTokens} token：训练时会被截断，建议先裁短或提高最大长度`
      : null,
  })

  // —— 3) 重复率（完全 + 近似）——
  const exact = new Map()
  samples.forEach((sample) => {
    const key = canonicalText(sample.text)
    if (key === '') return
    const bucket = exact.get(key)
    if (bucket) bucket.push(sample.index)
    else exact.set(key, [sample.index])
  })
  const exactDupIndices = new Set()
  const exactGroups = []
  for (const indices of exact.values()) {
    if (indices.length > 1) {
      exactGroups.push(indices)
      indices.forEach((index) => exactDupIndices.add(index))
    }
  }
  const near = findNearDuplicates(samples, options)
  const nearDupIndices = new Set()
  for (const pair of near.pairs) {
    nearDupIndices.add(pair.a)
    nearDupIndices.add(pair.b)
  }
  const dupIndices = new Set([...exactDupIndices, ...nearDupIndices])
  const duplicateRate = total === 0 ? 0 : round(dupIndices.size / total, 4)
  const duplicateBlocking = duplicateRate > options.duplicateBlockRate
  checks.push({
    id: 'duplicates',
    label: '重复率',
    value: duplicateRate,
    unit: '比例',
    threshold: `≤ ${Math.round(options.duplicateBlockRate * 100)}%（完全重复 ∪ 近似重复）`,
    pass: !duplicateBlocking,
    blocking: duplicateBlocking,
    message: `重复率 ${(duplicateRate * 100).toFixed(1)}%（完全重复 ${exactDupIndices.size} 条 + 近似重复 ${nearDupIndices.size} 条${near.capped ? `，只比较了前 ${near.compared} 条` : ''}）`,
    advice: duplicateBlocking
      ? `重复率超过 ${Math.round(options.duplicateBlockRate * 100)}%：先按完全重复去重、再人工看近似重复对；高重复训练集会让模型背模板，eval 也测不出真实提升`
      : (dupIndices.size > 0 ? '有少量重复，建议去重后再训（重复样本会让 loss 虚低）' : null),
    detail: {
      exactGroups: exactGroups.slice(0, 10),
      nearExamples: near.pairs.slice(0, 10),
      nearSimilarityThreshold: options.nearDuplicateThreshold,
      shingleSize: options.shingleSize,
      comparedSamples: near.compared,
      capped: near.capped,
      duplicateIndices: [...dupIndices].sort((a, b) => a - b).slice(0, 50),
    },
  })

  // —— 4) 空样本 ——
  const emptyIndices = samples.filter((sample) => canonicalText(sample.text) === '').map((sample) => sample.index)
  const emptyRate = total === 0 ? 0 : round(emptyIndices.length / total, 4)
  const emptyBlocking = emptyRate > options.emptyBlockRate
  checks.push({
    id: 'empty',
    label: '空样本',
    value: emptyRate,
    unit: '比例',
    threshold: `≤ ${Math.round(options.emptyBlockRate * 100)}%`,
    pass: !emptyBlocking,
    blocking: emptyBlocking,
    message: `${emptyIndices.length} 条空样本（${(emptyRate * 100).toFixed(1)}%）`,
    advice: emptyBlocking ? '空样本比例过高：先删掉空行，再检查导出脚本是否漏字段' : (emptyIndices.length > 0 ? '删掉空样本再训，否则会教模型输出空串' : null),
    detail: { indices: emptyIndices.slice(0, 50) },
  })

  // —— 5) 超长样本 ——
  const overlongIndices = samples.filter((sample) => Math.ceil([...String(sample.text ?? '')].length / options.charsPerToken) > options.maxSampleTokens).map((sample) => sample.index)
  const overlongRate = total === 0 ? 0 : round(overlongIndices.length / total, 4)
  const overlongBlocking = overlongRate > options.overlongBlockRate
  checks.push({
    id: 'overlong',
    label: '超长样本',
    value: overlongRate,
    unit: '比例',
    threshold: `≤ ${Math.round(options.overlongBlockRate * 100)}% 超过 ${options.maxSampleTokens} token`,
    pass: !overlongBlocking,
    blocking: overlongBlocking,
    message: `${overlongIndices.length} 条超过 ${options.maxSampleTokens} 粗估 token（${(overlongRate * 100).toFixed(1)}%）`,
    advice: overlongBlocking ? '超长样本会被截断，等于白标：先裁短或提高 max 长度再训' : (overlongIndices.length > 0 ? '少量超长样本，训练时会被截断，注意别把关键内容放在尾部' : null),
    detail: { indices: overlongIndices.slice(0, 50), maxSampleTokens: options.maxSampleTokens },
  })

  // —— 6) 标签缺失 ——
  const missingLabelIndices = samples
    .filter((sample) => sample.label === null || sample.label === undefined || String(sample.label).trim() === '')
    .map((sample) => sample.index)
  const missingLabelRate = total === 0 ? 0 : round(missingLabelIndices.length / total, 4)
  const missingLabelBlocking = missingLabelIndices.length > 0
  checks.push({
    id: 'labelMissing',
    label: '标签缺失',
    value: missingLabelIndices.length,
    unit: '条',
    threshold: 'SFT 必须每一条都有监督目标（completion / 最后一条 assistant）',
    pass: !missingLabelBlocking,
    blocking: missingLabelBlocking,
    message: `${missingLabelIndices.length} 条没有标签（${(missingLabelRate * 100).toFixed(1)}%）`,
    advice: missingLabelBlocking ? '缺标签的样本不能用来做监督微调：补上 completion，或把这些样本移到无监督语料里' : null,
    detail: { indices: missingLabelIndices.slice(0, 50) },
  })

  const blocking = checks.filter((check) => check.blocking).map((check) => check.id)
  const warnings = checks.filter((check) => !check.blocking && !check.pass).map((check) => check.id)
  const texts = samples.map((sample) => canonicalText(sample.text))
  const digest = createHash('sha256').update(JSON.stringify(texts)).digest('hex')

  return {
    action: 'dataset',
    ok: blocking.length === 0,
    count: total,
    format: parsed.format,
    label: parsed.label,
    parseErrors: parsed.parseErrors,
    snapshot: {
      sha256: digest,
      short: digest.slice(0, 12),
      count: total,
      bytes: Buffer.byteLength(JSON.stringify(texts), 'utf8'),
      orderSensitive: true,
    },
    options,
    checks,
    blocking,
    warnings,
    stats: {
      chars: lengthInfo.chars,
      approxTokens: lengthInfo.approxTokens,
      duplicateRate,
      emptyRate,
      overlongRate,
      missingLabelRate,
    },
    notes: [
      'token 是粗估（字符 ÷ charsPerToken），不是 tokenizer 的精确计数；成本估算用它即可，抠精确值请用对应模型的分词器',
      '近似重复用 shingle + Jaccard 粗判，目标是发现模板化灌水，不是学术级去重',
      blocking.length > 0 ? `有 ${blocking.length} 项阻断：${blocking.join(' / ')}——先修这些再谈开训` : '六项体检都过了：可以进入成本与验收计划',
    ],
  }
}
