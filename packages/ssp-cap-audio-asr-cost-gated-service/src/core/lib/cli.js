#!/usr/bin/env node
/**
 * `ssp-audio-asr` 命令行：同一套「先算钱再转写」的零依赖入口，便于 CI 与任何 AI 直接调用。
 *
 * 约定（为被 AI 调用而设计）：
 * - 正常结果写 stdout；错误写 stderr，绝不混在一起；
 * - `--json` 时 stdout 只有一个 JSON 对象；`--srt` 时 stdout 只有字幕；
 * - 退出码四档：
 *     0 = 转写完成
 *     1 = 参数 / 输入文件错误（什么都没做）
 *     2 = **被闸门拒绝**（超预算 / 估不出价），一次 provider 都没调、一分钱没花
 *     3 = 降级（没有 provider 或调用失败），只返回本地 metadata
 *
 * 用法：
 *   node lib/cli.js --file meeting.mp3
 *   node lib/cli.js --file meeting.mp3 --estimate          # 只算钱
 *   node lib/cli.js --file meeting.mp3 --max-usd 0.02      # 超了直接拒
 *   node lib/cli.js --file meeting.mp3 --json --language zh
 *   node lib/cli.js --file meeting.mp3 --srt > out.srt
 */

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { VERSION, describeError, estimateJob, gate, transcribe } from './transcribe.mjs'
import { formatDuration, renderJson, renderSrt, renderText } from './format.mjs'
import { money } from './pricing.mjs'

const USAGE = `ssp-audio-asr ${VERSION} —— 音视频转写，开跑前先算钱

用法：
  node lib/cli.js --file <路径>            转写本地文件
  node lib/cli.js --url  <URL>             下载后转写
  node lib/cli.js --file <路径> --estimate  只给时长 / 单价 / 预估金额与闸门结论（不调 provider）

选项：
  --model <名字>       转写模型，默认 whisper-1（决定默认单价）
  --max-usd <美元>     预算上限；预估超过它就拒绝（0 = 一律不许花钱）
  --price <美元/分钟>   显式单价（覆盖单价表）
  --language <代码>    语言提示，例如 zh / en（原样透传给 provider）
  --speakers           要求说话人分离（provider 不支持时会说明被忽略）
  --assume-duration <秒>  容器头探不到时长时，用调用方给的秒数算钱
  --provider <名字>    openai（默认）｜fake（离线演示）｜none（只出 metadata）
  --json              输出 JSON（stdout 只有这一个对象）
  --srt               输出 SRT 字幕
  --brief             文本模式只给结论，不展开时间轴与局限
  --help, -h          显示本帮助
  --version, -v       只打印版本

退出码：0 完成 ｜ 1 参数/输入错误 ｜ 2 被闸门拒绝（未花钱）｜ 3 降级（只有 metadata）`

/** 参数错误（退出码 1）。 */
class UsageError extends Error {}

/**
 * 解析 argv（手写，为了不引 commander）。
 * @param {string[]} argv process.argv.slice(2)
 * @returns {object} 解析结果
 */
function parseArgs(argv) {
  const flags = { json: false, srt: false, brief: false, estimate: false, speakers: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const takeValue = (name) => {
      const next = argv[++index]
      if (next === undefined) throw new UsageError(`${name} 需要一个值`)
      return next
    }
    switch (arg) {
      case '--help': case '-h': flags.help = true; break
      case '--version': case '-v': flags.version = true; break
      case '--json': flags.json = true; break
      case '--srt': flags.srt = true; break
      case '--brief': flags.brief = true; break
      case '--estimate': case '--dry-run': flags.estimate = true; break
      case '--speakers': flags.speakers = true; break
      case '--file': flags.file = takeValue('--file'); break
      case '--url': flags.url = takeValue('--url'); break
      case '--model': flags.model = takeValue('--model'); break
      case '--provider': flags.provider = takeValue('--provider'); break
      case '--language': flags.language = takeValue('--language'); break
      case '--max-usd': flags.maxUsd = toNumber(takeValue('--max-usd'), '--max-usd'); break
      case '--price': flags.price = toNumber(takeValue('--price'), '--price'); break
      case '--assume-duration': flags.assumeDurationSec = toNumber(takeValue('--assume-duration'), '--assume-duration'); break
      default:
        if (arg.startsWith('--')) throw new UsageError(`未知参数 ${arg}`)
        throw new UsageError(`多余的参数 ${arg}`)
    }
  }
  return flags
}

/**
 * 解析非负数字。
 * @param {string} raw 原始值
 * @param {string} name 选项名
 * @returns {number} 数字
 */
function toNumber(raw, name) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new UsageError(`${name} 需要非负数字，收到 ${raw}`)
  return value
}

/**
 * 主流程。
 * @param {string[]} argv 参数
 * @returns {Promise<number>} 退出码
 */
async function main(argv) {
  const flags = parseArgs(argv)
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }
  if (flags.file && flags.url) throw new UsageError('--file 与 --url 只能给一个')
  if (!flags.file && !flags.url) throw new UsageError('必须给 --file <路径> 或 --url <网址>（--help 看用法）')

  const input = flags.file ? { file: flags.file } : { url: flags.url }
  const options = {
    model: flags.model,
    maxUsd: flags.maxUsd,
    pricePerMinute: flags.price,
    assumeDurationSec: flags.assumeDurationSec,
    language: flags.language,
    speakers: flags.speakers,
    provider: flags.provider,
  }

  if (flags.estimate) {
    const estimate = await estimateJob(input, options)
    const gateResult = gate(estimate)
    if (flags.json) {
      process.stdout.write(`${renderJson({
        tool: 'audio_asr_probe_and_transcribe',
        version: VERSION,
        mode: 'estimate',
        ...estimate,
        gate: { decision: gateResult.decision, allowed: gateResult.allowed, estimateUsd: gateResult.estimateUsd, maxUsd: gateResult.maxUsd },
        refusal: gateResult.refusal,
      })}\n`)
    } else {
      const lines = [
        `ssp-audio-asr ${VERSION} · 只算钱 · ${estimate.input.label}`,
        `  时长 ${formatDuration(estimate.durationSec)}（${estimate.durationSource}${estimate.durationExact ? '，精确' : ''}）`,
        `  单价 ${estimate.pricePerMinute === null ? 'unknown（模型不在单价表里）' : `${money(estimate.pricePerMinute)}/分钟`}`,
        `  预估 ${estimate.estimateUsd === null ? 'unknown（算不出来）' : money(estimate.estimateUsd)} · 上限 ${money(estimate.maxUsd)}`,
        `  闸门 ${gateResult.allowed ? '✅ 会放行' : `⛔ 会拒绝（${gateResult.refusal.kind}）：${gateResult.refusal.message}`}`,
      ]
      process.stdout.write(`${lines.join('\n')}\n`)
    }
    return gateResult.allowed ? 0 : 2
  }

  const result = await transcribe(input, options)

  if (flags.json) {
    process.stdout.write(`${renderJson(result)}\n`)
  } else if (flags.srt) {
    if (result.refused || result.degraded) {
      process.stderr.write(`没有可用的分段（${result.refused ? `被拒绝：${result.refusal?.kind}` : `降级：${result.degradedReason}`}），不输出 SRT\n`)
      return result.refused ? 2 : 3
    }
    process.stdout.write(renderSrt(result.segments))
  } else {
    process.stdout.write(`${renderText(result, { detail: flags.brief ? 'brief' : 'full' })}\n`)
    if (result.refused) process.stderr.write(`\n被闸门拒绝：${result.refusal?.message}\n建议：${result.refusal?.hint ?? ''}\n`)
    if (result.degraded) process.stderr.write(`\n降级为本地 metadata：${result.degradedReason} — ${result.degradedDetail ?? ''}\n`)
  }

  if (result.refused) return 2
  if (result.degraded) return 3
  return 0
}

/** 直接把文件跑起来时（node lib/cli.js）才执行；被 import 时只导出。 */
const isDirectRun = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }).catch((error) => {
    const info = describeError(error)
    process.stderr.write(`ssp-audio-asr ${VERSION} 出错：[${info.code}] ${info.message}\n`)
    if (info.hint) process.stderr.write(`→ ${info.hint}\n`)
    if (error instanceof UsageError) process.stderr.write(`\n${USAGE}\n`)
    process.exitCode = 1
  })
}

export { main, USAGE, parseArgs }
