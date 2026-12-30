/**
 * 零依赖媒体探测：**自己解析容器头**拿时长、编码、采样率、声道、比特率。
 *
 * 为什么要自己写：
 * - 成本闸门必须在「上传 / 调用 provider」之前就知道这段音频有多长，否则只能先花钱再报错；
 * - ffprobe / macOS afinfo 都是外部依赖，插件要求零运行时依赖，且不该假设用户机器上装了 ffmpeg。
 *
 * 诚实原则（本文件的核心约束）：
 * - 只在**头部真的写着时长**时给数字（wav 的 `data` 大小 + `byteRate`、mp3 的 Xing/VBRI 帧数、
 *   mp4 的 `mvhd` timescale+duration）；
 * - mp3 没有 Xing/VBRI 时按 CBR 假设推算，并把 `durationSource` 标成 `'cbr-assumption'`、
 *   把 `exact` 设成 false——这是「标注过的估算」，不是「猜」；
 * - 认不出的容器（ogg / flac / webm / aiff …）一律 `durationSec: null` + `durationSource: 'unknown'`，
 *   **绝不用文件大小除一个凭空的比特率凑数**。
 *
 * 支持的容器：`wav`(RIFF/WAVE)、`mp3`(MPEG-1/2/2.5 Layer I–III，含 ID3v2/ID3v1 跳过)、
 * `mp4`/`m4a`/`mov`(ISO BMFF 的 `mvhd` + `stsd` 音轨编码)。
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

/** MPEG 版本位 → 名字。 */
const MPEG_VERSION = { 0: 'mpeg-2.5', 2: 'mpeg-2', 3: 'mpeg-1' }

/** MPEG 层位 → 名字。 */
const MPEG_LAYER = { 1: 'layer-3', 2: 'layer-2', 3: 'layer-1' }

/** 采样率表：MPEG-1 / MPEG-2 / MPEG-2.5。 */
const MPEG_SAMPLE_RATES = {
  'mpeg-1': [44100, 48000, 32000],
  'mpeg-2': [22050, 24000, 16000],
  'mpeg-2.5': [11025, 12000, 8000],
}

/** 每帧采样数（决定「帧数 → 时长」的换算）。 */
const MPEG_SAMPLES_PER_FRAME = {
  'mpeg-1:layer-1': 384,
  'mpeg-1:layer-2': 1152,
  'mpeg-1:layer-3': 1152,
  'mpeg-2:layer-1': 384,
  'mpeg-2:layer-2': 1152,
  'mpeg-2:layer-3': 576,
  'mpeg-2.5:layer-1': 384,
  'mpeg-2.5:layer-2': 1152,
  'mpeg-2.5:layer-3': 576,
}

/** 比特率表（kbps），索引 0 = free、15 = bad，均为 null。 */
const MPEG_BITRATES = {
  'mpeg-1:layer-1': [null, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, null],
  'mpeg-1:layer-2': [null, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, null],
  'mpeg-1:layer-3': [null, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, null],
  'mpeg-2:layer-1': [null, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, null],
  'mpeg-2:layer-2': [null, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, null],
  'mpeg-2:layer-3': [null, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, null],
  'mpeg-2.5:layer-1': [null, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, null],
  'mpeg-2.5:layer-2': [null, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, null],
  'mpeg-2.5:layer-3': [null, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, null],
}

/** WAV `fmt ` 的格式码 → 编码名（够用即可，认不出的给 `wav_format_<n>`）。 */
const WAV_CODECS = {
  1: 'pcm',
  2: 'adpcm-ms',
  3: 'pcm-float',
  6: 'alaw',
  7: 'mulaw',
  0x11: 'adpcm-ima',
  0x55: 'mp3',
  0xfffe: 'extensible',
}

/** ISO BMFF 的 ftyp brand → 更贴近用户认知的容器名。 */
const MP4_BRANDS = {
  'M4A ': 'm4a',
  'M4B ': 'm4b',
  M4V: 'm4v',
  isom: 'mp4',
  iso2: 'mp4',
  mp41: 'mp4',
  mp42: 'mp4',
  avc1: 'mp4',
  dash: 'mp4',
  'qt  ': 'mov',
}

/** stsd 里的音轨格式 → 编码名。 */
const MP4_AUDIO_CODECS = {
  mp4a: 'aac',
  alac: 'alac',
  'ac-3': 'ac3',
  ec3: 'eac3',
  Opus: 'opus',
  fLaC: 'flac',
  'sowt': 'pcm-s16le',
  twos: 'pcm-s16be',
  lpcm: 'pcm',
  ulaw: 'pcm-mulaw',
  alaw: 'pcm-alaw',
}

/**
 * 建一个空的探测结果（也是「认不出」时的默认形状）。
 * @param {string} [note] 额外说明
 * @returns {object} 媒体信息
 */
function emptyMedia(note) {
  return {
    format: 'unknown',
    container: 'unknown',
    codec: null,
    durationSec: null,
    durationSource: 'unknown',
    exact: false,
    sampleRate: null,
    channels: null,
    bitsPerSample: null,
    bitRate: null,
    bitRateSource: null,
    bytes: null,
    notes: note ? [note] : [],
  }
}

/**
 * 按字节签别容器。
 * @param {Buffer} buffer 头部字节
 * @returns {'wav'|'mp3'|'mp4'|'ogg'|'flac'|'webm'|'aiff'|'amr'|'unknown'} 容器名
 */
export function sniffFormat(buffer) {
  if (!buffer || buffer.length < 4) return 'unknown'
  const ascii = (offset, length) => buffer.toString('latin1', offset, offset + length)
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return 'wav'
  if (ascii(0, 4) === 'FORM' && ['AIFF', 'AIFC'].includes(ascii(8, 4))) return 'aiff'
  if (ascii(0, 4) === 'fLaC') return 'flac'
  if (ascii(0, 4) === 'OggS') return 'ogg'
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'webm'
  if (ascii(0, 6) === '#!AMR\n') return 'amr'
  const boxType = ascii(4, 4)
  if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide'].includes(boxType)) return 'mp4'
  if (ascii(0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'mp3'
  // ID3v2 之后紧跟帧同步、或文件很短只截到一部分时，再兜一次
  if (buffer.length > 10 && buffer[0] === 0xff) return 'mp3'
  return 'unknown'
}

/**
 * 读 4 字节大端无符号整数。
 * @param {Buffer} buffer 缓冲
 * @param {number} offset 偏移
 * @returns {number} 值
 */
function u32be(buffer, offset) {
  return buffer.readUInt32BE(offset)
}

/**
 * 读 2 字节小端无符号整数。
 * @param {Buffer} buffer 缓冲
 * @param {number} offset 偏移
 * @returns {number} 值
 */
function u16le(buffer, offset) {
  return buffer.readUInt16LE(offset)
}

/**
 * 读 4 字节小端无符号整数。
 * @param {Buffer} buffer 缓冲
 * @param {number} offset 偏移
 * @returns {number} 值
 */
function u32le(buffer, offset) {
  return buffer.readUInt32LE(offset)
}

/**
 * 解析 WAV（RIFF/WAVE）：时长来自 `data` 块大小 ÷ `byteRate`。
 * @param {Buffer} buffer 头部字节
 * @param {{fileSize?:number}} [options] 文件总大小（数据块可能没被读进来）
 * @returns {object} 媒体信息
 */
export function probeWav(buffer, options = {}) {
  const media = emptyMedia()
  media.format = 'wav'
  media.container = 'riff/wave'
  const fileSize = options.fileSize ?? buffer.length
  media.bytes = fileSize

  let byteRate = null
  let dataSize = null
  let dataStart = null
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4)
    const size = u32le(buffer, offset + 4)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      let formatCode = u16le(buffer, body)
      media.channels = u16le(buffer, body + 2)
      media.sampleRate = u32le(buffer, body + 4)
      byteRate = u32le(buffer, body + 8)
      media.bitsPerSample = u16le(buffer, body + 14)
      // WAVE_FORMAT_EXTENSIBLE（0xFFFE）：真正的格式码在子格式 GUID 的前 2 字节
      if (formatCode === 0xfffe && size >= 40 && body + 26 <= buffer.length) {
        formatCode = u16le(buffer, body + 24)
      }
      const base = WAV_CODECS[formatCode] ?? `wav_format_${formatCode}`
      const bits = media.bitsPerSample
      media.codec = base === 'pcm' && bits ? `pcm-s${bits}le` : base === 'pcm-float' && bits ? `pcm-f${bits}le` : base
    } else if (id === 'data') {
      dataStart = body
      // 流式 wav 常把 data 大小写成 0 / 0xFFFFFFFF：那就用文件大小兜
      dataSize = size > 0 && size !== 0xffffffff ? size : Math.max(0, fileSize - body)
      break
    }
    if (size <= 0) break
    offset = body + size + (size % 2)
  }

  if (dataSize === null) {
    media.notes.push('WAV 里找不到 data 块，时长标 unknown')
    return media
  }
  if (!byteRate) {
    media.notes.push('WAV 的 fmt 块里 byteRate 缺失，时长标 unknown')
    return media
  }
  // 数据块比文件还大 = 文件被截断：按实际剩下的字节算，并说明
  const available = dataStart === null ? dataSize : Math.min(dataSize, Math.max(0, fileSize - dataStart))
  if (available !== dataSize) media.notes.push(`data 块声明 ${dataSize} 字节，但文件只剩 ${available} 字节（可能被截断）`)

  media.durationSec = round3(available / byteRate)
  media.durationSource = 'wav-data-chunk'
  media.exact = true
  media.bitRate = byteRate * 8
  media.bitRateSource = 'byteRate'
  return media
}

/**
 * 跳过文件头的 ID3v2 标签，返回音频数据起点。
 * @param {Buffer} buffer 头部字节
 * @returns {{start:number, hasId3:boolean, declaredSize:number}} ID3 信息
 */
export function skipId3v2(buffer) {
  if (buffer.length < 10 || buffer.toString('latin1', 0, 3) !== 'ID3') return { start: 0, hasId3: false, declaredSize: 0 }
  const flags = buffer[5]
  const size = (buffer[6] & 0x7f) * 0x200000 + (buffer[7] & 0x7f) * 0x4000 + (buffer[8] & 0x7f) * 0x80 + (buffer[9] & 0x7f)
  const footer = (flags & 0x10) !== 0 ? 10 : 0
  return { start: 10 + size + footer, hasId3: true, declaredSize: size }
}

/**
 * 解析一帧 MPEG 音频帧头。
 * @param {Buffer} buffer 缓冲
 * @param {number} offset 帧起点
 * @returns {object|null} 帧头信息，不是合法帧头则 null
 */
export function parseMpegFrame(buffer, offset) {
  if (offset + 4 > buffer.length) return null
  if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xe0) !== 0xe0) return null
  const b1 = buffer[offset + 1]
  const b2 = buffer[offset + 2]
  const b3 = buffer[offset + 3]
  const versionBits = (b1 >> 3) & 0x03
  const layerBits = (b1 >> 1) & 0x03
  const version = MPEG_VERSION[versionBits]
  const layer = MPEG_LAYER[layerBits]
  if (!version || !layer) return null
  const bitrateIndex = (b2 >> 4) & 0x0f
  const sampleRateIndex = (b2 >> 2) & 0x03
  const padding = (b2 >> 1) & 0x01
  const channelMode = (b3 >> 6) & 0x03
  const key = `${version}:${layer}`
  const bitrateKbps = MPEG_BITRATES[key][bitrateIndex]
  const sampleRate = MPEG_SAMPLE_RATES[version][sampleRateIndex]
  if (!bitrateKbps || !sampleRate) return null

  const samplesPerFrame = MPEG_SAMPLES_PER_FRAME[key]
  const layerIndex = Number(layerBits)
  const frameLength = layerIndex === 3
    ? Math.floor((12 * bitrateKbps * 1000) / sampleRate + padding) * 4
    : Math.floor((samplesPerFrame / 8) * bitrateKbps * 1000 / sampleRate) + padding

  return {
    version,
    layer,
    bitrateKbps,
    sampleRate,
    channels: channelMode === 3 ? 1 : 2,
    mono: channelMode === 3,
    samplesPerFrame,
    frameLength,
    hasCrc: (b1 & 0x01) === 0,
  }
}

/**
 * 在缓冲里找第一个合法帧头（避开 ID3 与可能的垃圾字节）。
 * @param {Buffer} buffer 缓冲
 * @param {number} from 起始偏移
 * @returns {number} 帧头偏移，找不到为 -1
 */
function findFrameSync(buffer, from) {
  for (let offset = from; offset + 4 <= buffer.length; offset++) {
    if (buffer[offset] !== 0xff) continue
    const frame = parseMpegFrame(buffer, offset)
    if (!frame) continue
    // 再验一次「下一帧也像帧头」或「这帧正好填满剩余数据」，避免把随机字节当帧
    const next = offset + frame.frameLength
    if (next + 4 > buffer.length || parseMpegFrame(buffer, next)) return offset
  }
  return -1
}

/**
 * 解析 MP3（MPEG-1/2/2.5 Layer I–III）。
 *
 * 时长优先级：Xing/Info 帧数 > VBRI 帧数 > CBR 推算（标 cbr-assumption）。
 * @param {Buffer} buffer 头部字节（至少覆盖第一帧）
 * @param {{fileSize?:number, tailHasId3v1?:boolean}} [options] 文件总大小与尾部信息
 * @returns {object} 媒体信息
 */
export function probeMp3(buffer, options = {}) {
  const media = emptyMedia()
  media.format = 'mp3'
  media.container = 'mpeg-audio'
  const fileSize = options.fileSize ?? buffer.length
  media.bytes = fileSize

  const id3 = skipId3v2(buffer)
  const frameOffset = findFrameSync(buffer, id3.start)
  if (frameOffset === -1) {
    media.notes.push('找不到 MPEG 帧同步，时长标 unknown')
    if (id3.hasId3) media.notes.push(`有 ID3v2 标签（声明 ${id3.declaredSize} 字节），但后面没有可解析的音频帧`)
    return media
  }
  const frame = parseMpegFrame(buffer, frameOffset)
  media.codec = `mp3`
  media.sampleRate = frame.sampleRate
  media.channels = frame.channels
  media.bitRate = frame.bitrateKbps * 1000
  media.bitRateSource = 'frame-header'

  const audioStart = frameOffset
  const audioEnd = fileSize - (options.tailHasId3v1 ? 128 : 0)
  const audioBytes = Math.max(0, audioEnd - audioStart)

  // Xing / Info（写在第一帧的 side info 里，VBR 文件的帧数与时长都在这里）
  const sideInfo = frame.version === 'mpeg-1' ? (frame.mono ? 17 : 32) : (frame.mono ? 9 : 17)
  const xingOffset = frameOffset + 4 + sideInfo
  const tag = xingOffset + 4 <= buffer.length ? buffer.toString('latin1', xingOffset, xingOffset + 4) : ''
  if (tag === 'Xing' || tag === 'Info') {
    const flags = u32be(buffer, xingOffset + 4)
    if ((flags & 0x0001) !== 0 && xingOffset + 12 <= buffer.length) {
      const frames = u32be(buffer, xingOffset + 8)
      media.durationSec = round3((frames * frame.samplesPerFrame) / frame.sampleRate)
      media.durationSource = tag === 'Xing' ? 'xing-frames' : 'info-frames'
      media.exact = true
      media.bitRate = audioBytes > 0 && media.durationSec > 0 ? Math.round((audioBytes * 8) / media.durationSec) : media.bitRate
      media.bitRateSource = 'file-size-average'
      return media
    }
    media.notes.push(`${tag} 头没有帧数字段，改用 CBR 推算`)
  }

  // VBRI（Fraunhofer 的 VBR 头，位置固定在第一帧后 32 字节）
  const vbriOffset = frameOffset + 4 + 32
  if (vbriOffset + 18 <= buffer.length && buffer.toString('latin1', vbriOffset, vbriOffset + 4) === 'VBRI') {
    const frames = u32be(buffer, vbriOffset + 14)
    media.durationSec = round3((frames * frame.samplesPerFrame) / frame.sampleRate)
    media.durationSource = 'vbri-frames'
    media.exact = true
    return media
  }

  // CBR 推算：字节数 × 8 ÷ 码率。VBR 文件没有 Xing 时会偏，所以不许标 exact
  media.durationSec = round3((audioBytes * 8) / (frame.bitrateKbps * 1000))
  media.durationSource = 'cbr-assumption'
  media.exact = false
  media.notes.push('没有 Xing/VBRI 头，按 CBR 码率推算时长；若这是 VBR 文件，实际时长可能差几秒')
  return media
}

/**
 * 读一个 ISO BMFF box 头。
 * @param {Buffer} buffer 缓冲
 * @param {number} offset 偏移
 * @returns {{type:string,size:number,headerSize:number}|null} box 信息
 */
function readBoxHeader(buffer, offset) {
  if (offset + 8 > buffer.length) return null
  let size = u32be(buffer, offset)
  const type = buffer.toString('latin1', offset + 4, offset + 8)
  let headerSize = 8
  if (size === 1) {
    if (offset + 16 > buffer.length) return null
    const high = u32be(buffer, offset + 8)
    const low = u32be(buffer, offset + 12)
    size = high * 0x100000000 + low
    headerSize = 16
  }
  if (size === 0) size = buffer.length - offset
  return { type, size, headerSize }
}

/**
 * 遍历一段缓冲里的所有 box。
 * @param {Buffer} buffer 缓冲
 * @param {number} from 起点
 * @param {number} to 终点
 * @returns {Array<{type:string,size:number,headerSize:number,start:number,bodyOffset:number,bodyLength:number}>} box 列表
 */
function listBoxes(buffer, from, to) {
  const boxes = []
  let offset = from
  while (offset + 8 <= to) {
    const header = readBoxHeader(buffer, offset)
    if (!header || header.size < header.headerSize) break
    boxes.push({
      type: header.type,
      size: header.size,
      headerSize: header.headerSize,
      start: offset,
      bodyOffset: offset + header.headerSize,
      bodyLength: Math.max(0, header.size - header.headerSize),
    })
    offset += header.size
  }
  return boxes
}

/**
 * 解析 `mvhd`：拿到 timescale 与 duration。
 * @param {Buffer} buffer 缓冲
 * @param {number} bodyOffset 盒体起点
 * @param {number} bodyLength 盒体长度
 * @returns {{timescale:number,durationUnits:number}|null} 时间信息
 */
function parseMvhd(buffer, bodyOffset, bodyLength) {
  if (bodyLength < 20) return null
  const version = buffer[bodyOffset]
  if (version === 1) {
    if (bodyLength < 32) return null
    const timescale = u32be(buffer, bodyOffset + 20)
    const high = u32be(buffer, bodyOffset + 24)
    const low = u32be(buffer, bodyOffset + 28)
    return { timescale, durationUnits: high * 0x100000000 + low }
  }
  const timescale = u32be(buffer, bodyOffset + 12)
  const durationUnits = u32be(buffer, bodyOffset + 16)
  return { timescale, durationUnits }
}

/**
 * 在 moov 里递归找出音轨编码（`stsd` 的第一条 entry）。
 * @param {Buffer} buffer 缓冲
 * @param {number} from 起点
 * @param {number} to 终点
 * @param {number} depth 递归深度（防御畸形文件）
 * @returns {string|null} 编码名
 */
function findStsdCodec(buffer, from, to, depth = 0) {
  if (depth > 6) return null
  for (const box of listBoxes(buffer, from, to)) {
    if (box.type === 'stsd' && box.bodyLength >= 16) {
      const format = buffer.toString('latin1', box.bodyOffset + 12, box.bodyOffset + 16)
      return MP4_AUDIO_CODECS[format] ?? format.trim() ?? null
    }
    if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(box.type)) {
      const found = findStsdCodec(buffer, box.bodyOffset, box.bodyOffset + box.bodyLength, depth + 1)
      if (found) return found
    }
  }
  return null
}

/**
 * 解析 MP4 / M4A / MOV（ISO BMFF）：时长来自 `mvhd`。
 * @param {Buffer} buffer 头部字节（需覆盖 ftyp 与 moov；moov 在尾部时由调用方另行提供）
 * @param {{fileSize?:number, moov?:Buffer, moovOffset?:number}} [options] 文件大小与单独读到的 moov
 * @returns {object} 媒体信息
 */
export function probeMp4(buffer, options = {}) {
  const media = emptyMedia()
  media.format = 'mp4'
  media.container = 'iso-bmff'
  const fileSize = options.fileSize ?? buffer.length
  media.bytes = fileSize

  // 顶层扫一遍，找 ftyp（定容器名）与 moov（定时长）
  const top = listBoxes(buffer, 0, buffer.length)
  const ftyp = top.find((box) => box.type === 'ftyp')
  if (ftyp && ftyp.bodyLength >= 4) {
    const brand = buffer.toString('latin1', ftyp.bodyOffset, ftyp.bodyOffset + 4)
    media.format = MP4_BRANDS[brand] ?? 'mp4'
    media.notes.push(`ftyp brand=${brand}`)
  }

  let moovBuffer = null
  let moovStart = 0
  const moovBox = top.find((box) => box.type === 'moov')
  if (options.moov) {
    moovBuffer = options.moov
    moovStart = options.moovOffset ?? 0
  } else if (moovBox) {
    moovBuffer = buffer
    moovStart = moovBox.start
  }

  if (!moovBuffer) {
    media.durationSource = 'unknown'
    media.notes.push('文件头里没有 moov（非 faststart 的 mp4），时长标 unknown')
    return media
  }

  const moovHeader = readBoxHeader(moovBuffer, moovStart)
  const bodyStart = moovStart + (moovHeader?.headerSize ?? 8)
  const bodyEnd = Math.min(moovBuffer.length, moovStart + (moovHeader?.size ?? 0))
  const inner = listBoxes(moovBuffer, bodyStart, bodyEnd)
  const mvhd = inner.find((box) => box.type === 'mvhd')
  if (mvhd) {
    const timing = parseMvhd(moovBuffer, mvhd.bodyOffset, mvhd.bodyLength)
    if (timing && timing.timescale > 0 && timing.durationUnits > 0 && timing.durationUnits !== 0xffffffff) {
      media.durationSec = round3(timing.durationUnits / timing.timescale)
      media.durationSource = 'mp4-mvhd'
      media.exact = true
      media.bitRate = Math.round((fileSize * 8) / media.durationSec)
      media.bitRateSource = 'file-size-average'
    } else {
      media.notes.push('mvhd 里 timescale/duration 缺失，时长标 unknown')
    }
  } else {
    media.notes.push('moov 里没有 mvhd，时长标 unknown')
  }

  const codec = findStsdCodec(moovBuffer, bodyStart, bodyEnd)
  if (codec) media.codec = codec
  else media.notes.push('没解析到音轨 stsd，编码标 null')
  return media
}

/**
 * 保留 3 位小数（秒）。
 * @param {number} value 秒数
 * @returns {number} 三位小数
 */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * 从内存缓冲探测媒体信息（测试、CLI 读小文件、工具已把字节读进内存时用）。
 * @param {Buffer} buffer 文件字节
 * @param {{fileName?:string, fileSize?:number}} [options] 文件名（认不出容器时用于说明）
 * @returns {object} 媒体信息
 */
export function probeBuffer(buffer, options = {}) {
  if (!buffer || buffer.length === 0) {
    const media = emptyMedia('空文件：0 字节，没有任何可探测的头部')
    media.bytes = 0
    return media
  }
  const format = sniffFormat(buffer)
  if (format === 'wav') return probeWav(buffer, { fileSize: buffer.length })
  if (format === 'mp3') {
    // 文件尾的 ID3v1 是 128 字节标签，不算音频字节（否则时长会多算约 8ms）
    const tailHasId3v1 = buffer.length >= 128 && buffer.toString('latin1', buffer.length - 128, buffer.length - 125) === 'TAG'
    return probeMp3(buffer, { fileSize: buffer.length, tailHasId3v1 })
  }
  if (format === 'mp4') return probeMp4(buffer, { fileSize: buffer.length })
  const media = emptyMedia(
    format === 'unknown'
      ? '认不出容器（不是 wav / mp3 / mp4 系），时长标 unknown'
      : `容器 ${format} 未实现解析（只解析 wav / mp3 / mp4 系），时长标 unknown`,
  )
  media.format = format
  media.container = format
  media.bytes = buffer.length
  return media
}

/** 大文件只读前面这么多字节就够判定容器与第一帧（1 MB）。 */
const HEAD_BYTES = 1 << 20

/** moov 最多读这么多字节（正常 mp4 的 moov 是几百 KB 到几 MB）。 */
const MOOV_BYTES = 8 << 20

/**
 * 从磁盘文件探测媒体信息。
 *
 * **不整文件读进内存**：ASR 的输入动辄几十 MB 甚至上 GB 的视频，探测只需要头部 + 尾部 + moov。
 * @param {string} path 文件路径
 * @returns {object} 媒体信息
 */
export function probePath(path) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    if (size === 0) {
      const media = emptyMedia('空文件：0 字节，没有任何可探测的头部')
      media.bytes = 0
      return media
    }
    const head = Buffer.alloc(Math.min(size, HEAD_BYTES))
    readSync(fd, head, 0, head.length, 0)
    const format = sniffFormat(head)

    if (format === 'wav') return probeWav(head, { fileSize: size })

    if (format === 'mp3') {
      // ID3v1 是文件最后 128 字节，得单独看一眼，否则会把标签算进音频字节
      let tailHasId3v1 = false
      if (size >= 128) {
        const tail = Buffer.alloc(128)
        readSync(fd, tail, 0, 128, size - 128)
        tailHasId3v1 = tail.toString('latin1', 0, 3) === 'TAG'
      }
      return probeMp3(head, { fileSize: size, tailHasId3v1 })
    }

    if (format === 'mp4') {
      // moov 可能在文件尾（非 faststart），所以要按 box 表逐个跳，不能只看头部
      let offset = 0
      while (offset + 8 <= size) {
        const header = Buffer.alloc(16)
        const read = readSync(fd, header, 0, 16, offset)
        if (read < 8) break
        let boxSize = header.readUInt32BE(0)
        const type = header.toString('latin1', 4, 8)
        let headerSize = 8
        if (boxSize === 1) {
          if (read < 16) break
          boxSize = header.readUInt32BE(8) * 0x100000000 + header.readUInt32BE(12)
          headerSize = 16
        }
        if (boxSize === 0) boxSize = size - offset
        if (type === 'moov') {
          const moov = Buffer.alloc(Math.min(boxSize, MOOV_BYTES))
          readSync(fd, moov, 0, moov.length, offset)
          return probeMp4(head, { fileSize: size, moov, moovOffset: 0 })
        }
        if (boxSize < headerSize) break
        offset += boxSize
      }
      return probeMp4(head, { fileSize: size })
    }

    const media = probeBuffer(head)
    media.bytes = size
    return media
  } finally {
    closeSync(fd)
  }
}
