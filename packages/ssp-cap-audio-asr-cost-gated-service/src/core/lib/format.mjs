/**
 * 渲染层：一份给人/给模型看的文本，一份纯 JSON，一份 SRT 字幕。
 * 模型侧只吃文本；程序侧走 `--json`；做字幕的走 `--srt`。
 */

import { money } from './pricing.mjs'

const BAR_WIDTH = 20

/**
 * 按「显示宽度」补空格（中文算 2 格），让中英混排的表格列对齐。
 * @param {string} text 文本
 * @param {number} width 目标显示宽度
 * @returns {string} 补齐后的文本
 */
export function padDisplay(text, width) {
  const displayWidth = (input) => [...input].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
  const current = displayWidth(String(text))
  return current >= width ? String(text) : `${text}${' '.repeat(width - current)}`
}

/**
 * 秒 → `12.3s` / `1m03.4s`。
 * @param {number|null|undefined} seconds 秒数
 * @returns {string} 文本
 */
export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'unknown'
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds - minutes * 60
  return `${minutes}m${rest.toFixed(1).padStart(4, '0')}s`
}

/**
 * 秒 → `mm:ss.mmm`（给人看的行首时间戳）。
 * @param {number} seconds 秒
 * @returns {string} 时间戳
 */
export function clock(seconds) {
  const value = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  const minutes = Math.floor(value / 60)
  const rest = value - minutes * 60
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`
}

/**
 * 秒 → SRT 的 `HH:MM:SS,mmm`。
 * @param {number} seconds 秒
 * @returns {string} SRT 时间戳
 */
export function srtClock(seconds) {
  const value = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  const hours = Math.floor(value / 3600)
  const minutes = Math.floor((value - hours * 3600) / 60)
  const rest = value - hours * 3600 - minutes * 60
  const whole = Math.floor(rest)
  const millis = Math.round((rest - whole) * 1000)
  const carry = millis === 1000 ? 1 : 0
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(whole + carry).padStart(2, '0')},${String(millis === 1000 ? 0 : millis).padStart(3, '0')}`
}

/**
 * 字节 → `2.1 MB`。
 * @param {number|null|undefined} bytes 字节数
 * @returns {string} 文本
 */
export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`
  return `${(bytes / 1073741824).toFixed(2)} GB`
}

/**
 * 渲染领导作——闸门结论那一行（三种结局各一句话）。
 * @param {object} result transcribe() 的返回值
 * @returns {string} 一行文本
 */
export function gateLine(result) {
  if (result.refused) {
    const refusal = result.refusal ?? {}
    return `闸门 ⛔ 拒绝（${refusal.kind ?? 'refused'}）：${refusal.message ?? ''}　provider 调用 0 次 · 已花 $0`
  }
  if (result.degraded) return `闸门 ✅ 放行 · 降级（${result.degradedReason}）：没有转写，只出本地 metadata · 已花 $0`
  const price = result.estimate?.pricePerMinute
  const span = result.durationSec === null ? '时长 unknown' : formatDuration(result.durationSec)
  return `闸门 ✅ 放行：${money(price)}/分钟 × ${span} = ${money(result.costUsd)}　上限 ${money(result.gate?.maxUsd)}`
}

/**
 * 渲染分段列表。
 * @param {Array<object>} segments 分段
 * @param {{limit?:number}} [options] 最多渲染几段
 * @returns {string[]} 若干行
 */
export function segmentLines(segments, options = {}) {
  const limit = options.limit ?? 20
  const lines = []
  const list = Array.isArray(segments) ? segments : []
  for (const segment of list.slice(0, limit)) {
    const speaker = segment.speaker ? `[${segment.speaker}] ` : ''
    lines.push(`    ${clock(segment.start)} → ${clock(segment.end)}  ${speaker}${segment.text}`)
  }
  if (list.length > limit) lines.push(`    … 还有 ${list.length - limit} 段，用 --json 取全量`)
  return lines
}

/**
 * 渲染「本地 metadata」块（降级与被拒时最有用的一段）。
 * @param {object} result transcribe() 的返回值
 * @returns {string[]} 若干行
 */
export function mediaLines(result) {
  const media = result.media ?? {}
  const facts = [
    `容器 ${media.format ?? 'unknown'}${media.container && media.container !== media.format ? `/${media.container}` : ''}`,
    `编码 ${media.codec ?? 'unknown'}`,
    `时长 ${formatDuration(media.durationSec)}（${media.durationSource ?? 'unknown'}${media.exact ? '，精确' : media.durationSec === null ? '' : '，估算'}）`,
    `采样率 ${media.sampleRate ? `${(media.sampleRate / 1000).toFixed(1)} kHz` : 'unknown'}`,
    `声道 ${media.channels ?? 'unknown'}`,
    `比特率 ${media.bitRate ? `${Math.round(media.bitRate / 1000)} kbps` : 'unknown'}`,
    `体积 ${formatBytes(media.bytes ?? result.input?.bytes)}`,
  ]
  const lines = [`  本地 metadata：${facts.join(' · ')}`]
  for (const note of media.notes ?? []) lines.push(`    · ${note}`)
  return lines
}

/**
 * 渲染文本报告。
 * @param {object} result transcribe() / estimateJob() 的返回值
 * @param {{detail?:'full'|'brief'}} [options] 渲染选项
 * @returns {string} 文本报告
 */
export function renderText(result, options = {}) {
  const detail = options.detail ?? 'full'
  const lines = []
  const input = result.input ?? {}
  const label = input.label ?? input.file ?? '(输入)'

  lines.push(`ssp-audio-asr ${result.version ?? ''} · ${input.kind ?? 'file'} · ${label}`.replace('  ·', ' ·'))
  lines.push(...mediaLines(result))
  lines.push('')

  if (result.refused) {
    lines.push(`  结论：⛔ 拒绝执行（没有花一分钱）`)
    lines.push(`  ${gateLine(result)}`)
    if (result.refusal?.hint) lines.push(`  建议：${result.refusal.hint}`)
  } else if (result.degraded) {
    lines.push(`  结论：⚠️ 降级（${result.degradedReason}）——没有转写结果`)
    lines.push(`  ${gateLine(result)}`)
    if (result.degradedDetail) lines.push(`  原因：${result.degradedDetail}`)
  } else {
    const chars = [...(result.text ?? '')].length
    lines.push(`  结论：✅ 转写完成 · provider ${result.provider} · 模型 ${result.model} · 语言 ${result.language ?? 'unknown'}`)
    lines.push(`  ${gateLine(result)}`)
    lines.push(`  分段 ${result.segments?.length ?? 0} 段 · 正文 ${chars} 字`)
    if (detail === 'full' && (result.segments?.length ?? 0) > 0) {
      lines.push('')
      lines.push('  时间轴：')
      lines.push(...segmentLines(result.segments))
    }
  }

  if (result.estimate) {
    lines.push('')
    lines.push(`  单价表：${result.estimate.priceTable ?? ''}`)
  }

  if (detail === 'full') {
    if ((result.notes ?? []).length > 0) {
      lines.push('')
      lines.push('  说明：')
      for (const note of result.notes) lines.push(`    · ${note}`)
    }
    lines.push('')
    lines.push('  已知局限：')
    for (const limitation of result.limitations ?? []) lines.push(`    · ${limitation}`)
  }

  return lines.join('\n')
}

/**
 * 渲染 SRT 字幕。
 * @param {Array<object>} segments 分段
 * @returns {string} SRT 文本
 */
export function renderSrt(segments) {
  const list = Array.isArray(segments) ? segments : []
  const blocks = list.map((segment, index) => {
    const speaker = segment.speaker ? `[${segment.speaker}] ` : ''
    return `${index + 1}\n${srtClock(segment.start)} --> ${srtClock(segment.end)}\n${speaker}${segment.text}`
  })
  return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`
}

/**
 * 渲染纯 JSON（`--json` 用）。
 * @param {object} value 任意可序列化值
 * @returns {string} 缩进 JSON
 */
export function renderJson(value) {
  return JSON.stringify(value, null, 2)
}

/**
 * 画一个 ASCII 进度条（预算占用率）。
 * @param {number} ratio 0–1
 * @returns {string} 进度条
 */
export function usageBar(ratio) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  const filled = Math.round(clamped * BAR_WIDTH)
  return `${'█'.repeat(filled)}${'░'.repeat(BAR_WIDTH - filled)}`
}
