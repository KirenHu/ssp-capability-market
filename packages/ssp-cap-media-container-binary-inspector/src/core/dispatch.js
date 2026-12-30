/**
 * media-container-inspector — identify audio and video files from their real bytes.
 *
 * Registers the `inspect_media` tool. It sniffs the true container from magic
 * bytes (never trusting the extension) and then parses that container to report
 * duration, codecs, resolution, channels, sample rate, bitrate, and tags.
 *
 * Covered containers: ISO-BMFF (MP4/MOV/M4A/3GP), Matroska/WebM, RIFF
 * (WAV/AVI), Ogg (Vorbis/Opus/FLAC/Theora/Speex), native FLAC, ASF (WMV/WMA),
 * MPEG audio (MP3), AAC in ADTS framing, AC-3/E-AC-3, MPEG-TS/M2TS, MPEG
 * elementary streams, and M3U/M3U8 playlists.
 *
 * Deliberately read-only and advisory: it never writes, transcodes, extracts,
 * converts, or downloads anything, performs no network I/O (M3U8 segment URIs
 * are reported as references only), and the tool description instructs the
 * model to report its findings and stop rather than launch follow-up work.
 */
import { open, stat } from 'node:fs/promises';
import { resolve, extname, isAbsolute } from 'node:path';
import { parseIsoBmff } from './mp4.js';
import { parseMp3, parseFrameHeader, bitrateLabel } from './mp3.js';
import { parseM3u8, looksLikeM3u8 } from './m3u8.js';
import { parseRiff, riffFormName } from './riff.js';
import { parseFlac, parseFlacStreamInfo } from './flac.js';
import { parseOgg, looksLikeOgg } from './ogg.js';
import { parseMatroska, looksLikeMatroska } from './matroska.js';
import { parseAsf, looksLikeAsf } from './asf.js';
import {
  parseAdts, parseAc3, parseMpegTs, parseMpegElementary,
  parseAdtsHeader, parseAc3Header,
} from './elementary.js';


/** Bytes read from the head of a file — enough for tags plus the moov atom in most files. */
const DEFAULT_HEAD_BYTES = 8 * 1024 * 1024;
/** Bytes read from the tail, for ID3v1 trailers and trailing moov atoms. */
const TAIL_BYTES = 512 * 1024;

/**
 * Extensions this tool understands, used only as a hint — the bytes decide.
 * `.m3u8`/`.m3u` are text playlists, not media containers; they are parsed as
 * text and their referenced segments are never fetched.
 */
const MEDIA_EXTENSIONS = new Set([
  // ISO-BMFF family
  '.mp4', '.m4v', '.m4a', '.m4b', '.m4p', '.mov', '.qt', '.3gp', '.3g2', '.3gp2', '.ismv', '.isma', '.dash', '.heic', '.heif', '.avif',
  // MPEG audio / elementary
  '.mp3', '.mp2', '.mp1', '.mpa', '.mpeg', '.mpg', '.mpe', '.m1v', '.m2v', '.mpv',
  // AAC / Dolby
  '.aac', '.adts', '.ac3', '.ec3', '.eac3', '.dd', '.a52',
  // RIFF family
  '.wav', '.wave', '.avi', '.webp',
  // Matroska family
  '.mkv', '.mka', '.mks', '.mk3d', '.webm',
  // Ogg family
  '.ogg', '.oga', '.ogv', '.ogx', '.opus', '.spx',
  // Native codecs
  '.flac', '.alac', '.ape', '.wv', '.tta',
  // ASF family
  '.asf', '.wmv', '.wma',
  // Transport / program streams
  '.ts', '.m2ts', '.mts', '.tp', '.vob', '.ps',
  // Playlists (plain text)
  '.m3u8', '.m3u',
]);

/** Extensions that are plain text playlists rather than binary containers. */
const PLAYLIST_EXTENSIONS = new Set(['.m3u8', '.m3u']);

/**
 * Extension aliases per detected container, used for the mismatch note.
 * The bytes always win; this only decides whether to flag a disagreement.
 */
const EXPECTED_EXTENSIONS = {
  'iso-bmff': ['.mp4', '.m4v', '.m4a', '.m4b', '.m4p', '.mov', '.qt', '.3gp', '.3g2', '.3gp2', '.ismv', '.isma', '.dash', '.heic', '.heif', '.avif'],
  mp3: ['.mp3', '.mp2', '.mp1', '.mpa'],
  m3u8: ['.m3u8', '.m3u'],
  wav: ['.wav', '.wave'],
  avi: ['.avi'],
  matroska: ['.mkv', '.mka', '.mks', '.mk3d', '.webm'],
  ogg: ['.ogg', '.oga', '.ogv', '.ogx', '.opus', '.spx'],
  flac: ['.flac'],
  asf: ['.asf', '.wmv', '.wma'],
  adts: ['.aac', '.adts'],
  ac3: ['.ac3', '.ec3', '.eac3', '.dd', '.a52'],
  mpegts: ['.ts', '.m2ts', '.mts', '.tp'],
  mpeg: ['.mpeg', '.mpg', '.mpe', '.m1v', '.m2v', '.mpv', '.vob', '.ps'],
};

/** Format seconds as `H:MM:SS.mmm` for readable reporting. */
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const secsText = secs.toFixed(3).padStart(6, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${secsText}`
    : `${minutes}:${secsText}`;
}

/**
 * Read a head and tail slice of a file plus its size.
 * Only reads — never opens for writing.
 * @param {string} path - absolute file path
 * @param {number} headBytes - maximum bytes to read from the start
 * @returns {Promise<{ buffer: Buffer, size: number, headBytes: number, tailBytes: number }>}
 */
async function readSlices(path, headBytes) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`not a regular file: ${path}`);

  const size = info.size;
  if (size === 0) throw new Error('file is empty (0 bytes)');

  const headLength = Math.min(size, headBytes);
  const handle = await open(path, 'r');
  try {
    const head = Buffer.allocUnsafe(headLength);
    await handle.read(head, 0, headLength, 0);

    let tail = Buffer.alloc(0);
    if (size > headLength) {
      const tailStart = Math.max(headLength, size - TAIL_BYTES);
      const tailLength = size - tailStart;
      tail = Buffer.allocUnsafe(tailLength);
      await handle.read(tail, 0, tailLength, tailStart);
    }

    return { buffer: head, size, headBytes: headLength, tailBytes: tail.length, tail };
  } finally {
    await handle.close();
  }
}

/**
 * Sniff the true container from magic bytes rather than the extension.
 *
 * Order matters: unambiguous binary signatures are tested first, then the
 * headerless formats that must be confirmed by a second frame/sync, and only
 * then the plain-text playlist check — a text file is far more likely to begin
 * with "#EXTM3U" than a binary container is.
 *
 * @param {Buffer} buffer - the file head
 * @returns {string} a container key used to dispatch the right parser
 */
function sniffFormat(buffer) {
  // --- Fixed-signature containers -------------------------------------------------
  if (buffer.length >= 12) {
    const boxType = buffer.toString('latin1', 4, 8);
    if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'styp', 'sidx'].includes(boxType)) {
      return 'iso-bmff';
    }
  }

  const form = riffFormName(buffer);
  if (form === 'wave') return 'wav';
  if (form === 'avi') return 'avi';
  if (form) return 'riff-other';

  if (looksLikeMatroska(buffer)) return 'matroska';
  if (looksLikeOgg(buffer)) return 'ogg';
  if (looksLikeAsf(buffer)) return 'asf';
  if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'fLaC') return 'flac';

  // --- Headerless / syncword-based formats ----------------------------------------
  const afterTag = skipLeadingId3(buffer);

  // Transport streams are checked BEFORE the loose MPEG-audio probe: a TS packet
  // is full of 0x47 sync bytes, and a run of them can produce a byte pattern
  // that parses as a plausible MPEG audio frame header. The TS test is far more
  // specific (four sync bytes at exact 188/192/204-byte spacing), so it wins.
  if (probeMpegTs(buffer)) return 'mpegts';

  // MP3 is checked before AAC because both are MPEG audio with different syncs.
  if (buffer.length >= 3 && buffer.toString('latin1', 0, 3) === 'ID3') {
    // An ID3 tag can front an MP3 or an AAC(ADTS) stream; the payload decides.
    if (probeAdts(buffer, afterTag)) return 'adts';
    if (probeMp3Confirmed(buffer, afterTag)) return 'mp3';
    return 'mp3';
  }
  if (probeMp3Confirmed(buffer, afterTag)) return 'mp3';

  if (probeAdts(buffer, afterTag)) return 'adts';
  if (probeAc3(buffer, afterTag)) return 'ac3';
  if (probeMpegElementary(buffer, afterTag)) return 'mpeg';

  // Playlists are plain text, so check last.
  if (looksLikeM3u8(buffer)) return 'm3u8';
  return 'unknown';
}

/**
 * Confirm an MP3 by requiring the frame CHAIN to line up, not just one header.
 *
 * A single valid-looking 4-byte header is weak evidence: a 188-byte MPEG-TS
 * packet contains byte sequences that satisfy it. Requiring that frame N's
 * predicted length lands exactly on frame N+1's header (and that at least two
 * consecutive frames agree on version/layer/sample rate) rejects those.
 *
 * @param {Buffer} buffer - the file head
 * @param {number} start - offset to begin scanning from
 * @returns {boolean}
 */
function probeMp3Confirmed(buffer, start) {
  const limit = Math.min(buffer.length - 4, start + 65536);
  for (let offset = start; offset <= limit; offset += 1) {
    const first = parseFrameHeader(buffer, offset);
    if (!first) continue;

    const second = parseFrameHeader(buffer, offset + first.frameLength);
    if (!second) continue;
    // Consecutive frames must agree on the stream's fixed parameters.
    if (second.version !== first.version || second.layer !== first.layer
      || second.sampleRate !== first.sampleRate) {
      continue;
    }
    // A third frame makes the chain much more convincing where bytes allow.
    const third = parseFrameHeader(buffer, offset + first.frameLength + second.frameLength);
    if (third && (third.version !== first.version || third.sampleRate !== first.sampleRate)) continue;
    return true;
  }
  return false;
}

/** Return the offset just past a leading ID3v2 tag, or 0 when there is none. */
function skipLeadingId3(buffer) {
  if (buffer.length < 10 || buffer.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
  const end = 10 + size;
  return end > 0 && end < buffer.length ? end : 0;
}

/** Find the first ADTS syncword and confirm the next frame lands where predicted. */
function probeAdts(buffer, start) {
  const limit = Math.min(buffer.length - 7, start + 65536);
  for (let offset = start; offset <= limit; offset += 1) {
    // Cheap pre-filter before the full header parse.
    if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xf0) !== 0xf0) continue;
    const header = parseAdtsHeader(buffer, offset);
    if (!header) continue;
    const next = parseAdtsHeader(buffer, offset + header.frameLength);
    if (next && next.sampleRate === header.sampleRate) return true;
    // A single unconfirmed frame is not enough evidence on its own.
  }
  return false;
}

/** Find the first AC-3 syncword and confirm the frame chain. */
function probeAc3(buffer, start) {
  const limit = Math.min(buffer.length - 8, start + 65536);
  for (let offset = start; offset <= limit; offset += 1) {
    if (buffer[offset] !== 0x0b || buffer[offset + 1] !== 0x77) continue;
    const header = parseAc3Header(buffer, offset);
    if (!header || !header.frameSizeBytes) continue;
    const next = parseAc3Header(buffer, offset + header.frameSizeBytes);
    if (next && next.sampleRate === header.sampleRate) return true;
  }
  return false;
}

/** Check for the MPEG-TS packet sync pattern at 188/192/204-byte spacing. */
function probeMpegTs(buffer) {
  for (const packetSize of [188, 192, 204]) {
    const start = packetSize === 192 ? 4 : 0;
    if (buffer.length > start + packetSize * 3
      && buffer[start] === 0x47
      && buffer[start + packetSize] === 0x47
      && buffer[start + packetSize * 2] === 0x47
      && buffer[start + packetSize * 3] === 0x47) {
      return true;
    }
  }
  return false;
}

/** Look for an MPEG video/sequence or program-stream start code. */
function probeMpegElementary(buffer, start) {
  const limit = Math.min(buffer.length - 4, start + 65536);
  for (let offset = start; offset <= limit; offset += 1) {
    if (buffer[offset] === 0x00 && buffer[offset + 1] === 0x00 && buffer[offset + 2] === 0x01) {
      const code = buffer[offset + 3];
      if (code === 0xb3 || code === 0xba) return true; // sequence header / pack start
    }
  }
  return false;
}

/** Render a one-line summary used as the tool result's headline. */
function summarize(kind, parsed) {
  const parts = [];
  const pushDuration = () => {
    if (parsed.durationSeconds !== undefined) parts.push(formatDuration(parsed.durationSeconds));
  };
  const pushVideo = () => {
    if (parsed.video) {
      const dims = parsed.video.width && parsed.video.height
        ? `${parsed.video.width}x${parsed.video.height}`
        : 'unknown size';
      parts.push(`${parsed.video.codec ?? 'video'} ${dims}`);
    }
  };
  const pushAudio = () => {
    if (parsed.audio) {
      parts.push(`${parsed.audio.codec ?? 'audio'}${parsed.audio.channels ? ` ${parsed.audio.channels}ch` : ''}`);
    }
  };

  switch (kind) {
    case 'iso-bmff':
      parts.push(`ISO-BMFF (${parsed.brand ?? 'unknown brand'})`);
      pushDuration();
      pushVideo();
      pushAudio();
      break;

    case 'matroska':
      parts.push(parsed.docType === 'webm' ? 'WebM' : 'Matroska');
      pushDuration();
      pushVideo();
      pushAudio();
      break;

    case 'wav':
      parts.push('WAV');
      if (parsed.codec) parts.push(parsed.codec);
      pushDuration();
      if (parsed.sampleRate) parts.push(`${parsed.sampleRate} Hz`);
      if (parsed.channels) parts.push(`${parsed.channels}ch`);
      break;

    case 'avi':
      parts.push('AVI');
      pushDuration();
      pushVideo();
      pushAudio();
      break;

    case 'riff-other':
      parts.push(parsed.container ?? 'RIFF');
      break;

    case 'ogg':
      parts.push(`Ogg ${parsed.codec ?? ''}`.trim());
      if (parsed.channels) parts.push(`${parsed.channels}ch`);
      if (parsed.sampleRate) parts.push(`${parsed.sampleRate} Hz`);
      if (parsed.width && parsed.height) parts.push(`${parsed.width}x${parsed.height}`);
      if (parsed.streamCount > 1) parts.push(`${parsed.streamCount} streams`);
      break;

    case 'flac':
      parts.push('FLAC');
      pushDuration();
      if (parsed.sampleRate) parts.push(`${parsed.sampleRate} Hz`);
      if (parsed.channels) parts.push(`${parsed.channels}ch`);
      if (parsed.bitsPerSample) parts.push(`${parsed.bitsPerSample}-bit`);
      break;

    case 'asf':
      parts.push(parsed.container ?? 'ASF');
      pushDuration();
      pushVideo();
      pushAudio();
      break;

    case 'adts':
      parts.push(`AAC${parsed.profileName ? ` ${parsed.profileName}` : ''} (ADTS)`);
      pushDuration();
      if (parsed.sampleRate) parts.push(`${parsed.sampleRate} Hz`);
      if (parsed.channels) parts.push(`${parsed.channels}ch`);
      break;

    case 'ac3':
      parts.push(parsed.codec ?? 'AC-3');
      pushDuration();
      if (parsed.sampleRate) parts.push(`${parsed.sampleRate} Hz`);
      if (parsed.channels) parts.push(`${parsed.channels}ch`);
      if (parsed.bitrateKbps) parts.push(`${parsed.bitrateKbps} kbps`);
      break;

    case 'mpegts':
      parts.push(`MPEG-TS (${parsed.packetSize}-byte packets)`);
      if (parsed.programs?.length) parts.push(`${parsed.programs.length} program${parsed.programs.length === 1 ? '' : 's'}`);
      pushVideo();
      pushAudio();
      break;

    case 'mpeg':
      parts.push(parsed.codec ?? 'MPEG elementary stream');
      if (parsed.width && parsed.height) parts.push(`${parsed.width}x${parsed.height}`);
      break;

    case 'm3u8':
      parts.push(parsed.kindLabel ?? 'M3U playlist');
      if (parsed.kind === 'master') {
        if (parsed.variantCount) parts.push(`${parsed.variantCount} variant${parsed.variantCount === 1 ? '' : 's'}`);
      } else if (parsed.segmentCount) {
        const noun = parsed.kind === 'plain' ? 'track' : 'segment';
        parts.push(`${parsed.segmentCount} ${noun}${parsed.segmentCount === 1 ? '' : 's'}`);
      }
      if (parsed.totalDurationSeconds !== undefined) parts.push(formatDuration(parsed.totalDurationSeconds));
      if (parsed.encrypted) parts.push(`encrypted (${(parsed.encryptionMethods ?? []).join('/')})`);
      break;

    case 'mp3':
    default:
      parts.push(`MP3 ${parsed.version ?? ''} ${parsed.layer ?? ''}`.trim());
      pushDuration();
      if (parsed.sampleRate) parts.push(`${parsed.sampleRate} Hz`);
      if (parsed.bitrateKbps) parts.push(`${parsed.bitrateKbps} kbps`);
      break;
  }
  return parts.join(' · ');
}

/** Build the human-readable report body for one inspected file. */
function renderReport(report) {
  const lines = [];

  if (report.error) {
    lines.push(`Could not inspect ${report.path}`);
    lines.push(`  reason: ${report.error}`);
    return lines.join('\n');
  }

  lines.push(`${report.path}`);
  lines.push(`  format:     ${report.summary}`);
  lines.push(`  file size:  ${report.fileSizeBytes.toLocaleString('en-US')} bytes`);
  if (report.extensionMismatch) {
    lines.push(`  note:       extension "${report.extension}" disagrees with the actual content (${report.detectedFormat})`);
  }
  if (report.truncatedInspection) {
    lines.push(`  note:       large file — only the first ${report.inspectedHeadBytes.toLocaleString('en-US')} bytes plus the tail were read`);
  }

  const parsed = report.details;
  if (!parsed) {
    lines.push('  details:    unavailable');
    return lines.join('\n');
  }

  if (report.detectedFormat === 'iso-bmff' || report.detectedFormat === 'matroska') {
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s)`);
      if (parsed.durationBasis) lines.push(`              (${parsed.durationBasis})`);
      if (parsed.durationNote) lines.push(`              (${parsed.durationNote})`);
    }
    if (parsed.createdIso) lines.push(`  created:    ${parsed.createdIso}`);
    if (parsed.muxingApp) lines.push(`  muxing app: ${parsed.muxingApp}`);
    if (parsed.writingApp) lines.push(`  writing app: ${parsed.writingApp}`);
    if (parsed.timestampScaleNs !== undefined) lines.push(`  timescale:  ${parsed.timestampScaleNs} ns per tick`);
    if (parsed.docType) lines.push(`  doc type:   ${parsed.docType}`);
    if (parsed.video) {
      const v = parsed.video;
      lines.push(`  video:      ${v.codec ?? 'unknown'}${v.width ? ` ${v.width}x${v.height}` : ''}${v.frameRate ? ` @ ${v.frameRate.toFixed(3)} fps` : ''}${v.bitrateKbps ? ` @ ~${v.bitrateKbps} kbps` : ''}`);
    }
    if (parsed.audio) {
      const a = parsed.audio;
      lines.push(`  audio:      ${a.codec ?? 'unknown'}${a.channels ? ` ${a.channels}ch` : ''}${a.sampleRate ? ` ${a.sampleRate} Hz` : ''}${a.bitsPerSample ? ` ${a.bitsPerSample}-bit` : ''}${a.bitDepth ? ` ${a.bitDepth}-bit` : ''}${a.bitrateKbps ? ` @ ~${a.bitrateKbps} kbps` : ''}`);
    }
    if (parsed.tracks?.length) {
      const kinds = parsed.tracks
        .map((t) => `${t.kind ?? t.type ?? '?'}:${t.codecs?.[0] ?? t.codec ?? '?'}`)
        .join(', ');
      lines.push(`  tracks:     ${parsed.tracks.length} (${kinds})`);
    }
    if (parsed.streams?.length) {
      const kinds = parsed.streams.map((s) => `${s.codec} (serial ${s.serial})`).join(', ');
      lines.push(`  streams:    ${parsed.streams.length} (${kinds})`);
    }
  } else if (report.detectedFormat === 'wav') {
    if (parsed.codec) lines.push(`  codec:      ${parsed.codec}`);
    lines.push(`  channels:   ${parsed.channels ?? '?'}${parsed.channelLayout ? ` (${parsed.channelLayout})` : ''}`);
    if (parsed.sampleRate) lines.push(`  sample rate: ${parsed.sampleRate} Hz`);
    if (parsed.bitsPerSample) {
      lines.push(`  bit depth:  ${parsed.bitsPerSample}-bit${parsed.validBitsPerSample && parsed.validBitsPerSample !== parsed.bitsPerSample ? ` (${parsed.validBitsPerSample} valid)` : ''}`);
    }
    if (parsed.bitrateKbps) lines.push(`  bitrate:    ${parsed.bitrateKbps} kbps`);
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s)`);
    }
    if (parsed.dataBytes !== undefined) lines.push(`  data chunk: ${parsed.dataBytes.toLocaleString('en-US')} bytes`);
    if (parsed.chunks?.length) lines.push(`  chunks:     ${parsed.chunks.join(', ')}`);
  } else if (report.detectedFormat === 'avi') {
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s)`);
    }
    if (parsed.frameRate) lines.push(`  frame rate: ${parsed.frameRate.toFixed(3)} fps`);
    if (parsed.totalFrames) lines.push(`  frames:     ${parsed.totalFrames}`);
    if (parsed.width && parsed.height) lines.push(`  size:       ${parsed.width}x${parsed.height}`);
    if (parsed.video) lines.push(`  video:      ${parsed.video.codec ?? 'unknown'}${parsed.video.width ? ` ${parsed.video.width}x${parsed.video.height}` : ''}`);
    if (parsed.audio) {
      const a = parsed.audio;
      lines.push(`  audio:      ${a.codec ?? 'unknown'}${a.channels ? ` ${a.channels}ch` : ''}${a.sampleRate ? ` ${a.sampleRate} Hz` : ''}${a.bitsPerSample ? ` ${a.bitsPerSample}-bit` : ''}`);
    }
    if (parsed.streams?.length) {
      for (const stream of parsed.streams) {
        // A frame rate is only meaningful for a video stream; audio streams
        // carry a sample rate instead.
        const bits = [`${stream.type ?? '?'}/${stream.handler?.replace(/\0/g, '').trim() || '?'}`];
        if (stream.type === 'vids' && stream.rate) bits.push(`${stream.rate.toFixed(3)} fps`);
        if (stream.sampleRate) bits.push(`${stream.sampleRate} Hz`);
        if (stream.channels) bits.push(`${stream.channels}ch`);
        if (stream.bitsPerSample) bits.push(`${stream.bitsPerSample}-bit`);
        lines.push(`  stream:     ${bits.join(' ')}`);
      }
    }
    if (parsed.chunks?.length) lines.push(`  chunks:     ${parsed.chunks.join(', ')}`);
  } else if (report.detectedFormat === 'ogg') {
    if (parsed.codec) lines.push(`  codec:      ${parsed.codec}`);
    lines.push(`  pages:      ${parsed.pageCount} across ${parsed.streamCount} logical stream(s)`);
    if (parsed.channels) lines.push(`  channels:   ${parsed.channels}`);
    if (parsed.sampleRate) lines.push(`  sample rate: ${parsed.sampleRate} Hz`);
    if (parsed.inputSampleRate) lines.push(`  input rate: ${parsed.inputSampleRate} Hz (declared original, not the decode rate)`);
    if (parsed.bitrateKbps) lines.push(`  bitrate:    ${parsed.bitrateKbps} kbps (nominal)`);
    if (parsed.bitrateRange) lines.push(`  bitrate range: ${parsed.bitrateRange}`);
    if (parsed.width && parsed.height) lines.push(`  size:       ${parsed.width}x${parsed.height}`);
    if (parsed.frameRate) lines.push(`  frame rate: ${parsed.frameRate.toFixed(3)} fps`);
    if (parsed.codecVersion) lines.push(`  codec ver:  ${parsed.codecVersion}`);
    if (parsed.speexVersion) lines.push(`  speex ver:  ${parsed.speexVersion}`);
    if (parsed.flacVersion) lines.push(`  FLAC ver:   ${parsed.flacVersion}`);
    if (parsed.bitsPerSample) lines.push(`  bit depth:  ${parsed.bitsPerSample}-bit`);
    lines.push(`  granule:    ${parsed.lastGranulePosition}`);
    if (parsed.streams?.length > 1) {
      for (const stream of parsed.streams) {
        lines.push(`    - stream ${stream.serial}: ${stream.codec}, ${stream.pages} page(s), ${stream.packets} packet(s)`);
      }
    }
    if (parsed.granuleNote) lines.push(`  note:       ${parsed.granuleNote}`);
  } else if (report.detectedFormat === 'flac') {
    if (parsed.sampleRate) lines.push(`  sample rate: ${parsed.sampleRate} Hz`);
    if (parsed.channels) lines.push(`  channels:   ${parsed.channels}`);
    if (parsed.bitsPerSample) lines.push(`  bit depth:  ${parsed.bitsPerSample}-bit`);
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s)`);
    }
    if (parsed.totalSamples) lines.push(`  samples:    ${parsed.totalSamples.toLocaleString('en-US')}`);
    if (parsed.minBlockSize) lines.push(`  block size: ${parsed.minBlockSize}-${parsed.maxBlockSize}`);
    if (parsed.coverArt) lines.push(`  cover art:  ${parsed.coverArt}`);
    if (parsed.blocks?.length) lines.push(`  metadata:   ${parsed.blocks.join(', ')}`);
  } else if (report.detectedFormat === 'asf') {
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s)`);
      if (parsed.durationNote) lines.push(`              (${parsed.durationNote})`);
    }
    if (parsed.createdIso) lines.push(`  created:    ${parsed.createdIso}`);
    if (parsed.video) {
      const v = parsed.video;
      lines.push(`  video:      ${v.codec ?? 'unknown'}${v.width ? ` ${v.width}x${v.height}` : ''}`);
    }
    if (parsed.audio) {
      const a = parsed.audio;
      lines.push(`  audio:      ${a.codec ?? 'unknown'}${a.channels ? ` ${a.channels}ch` : ''}${a.sampleRate ? ` ${a.sampleRate} Hz` : ''}${a.bitsPerSample ? ` ${a.bitsPerSample}-bit` : ''}${a.bitrateKbps ? ` @ ~${a.bitrateKbps} kbps` : ''}`);
    }
    if (parsed.packetCount) lines.push(`  packets:    ${parsed.packetCount.toLocaleString('en-US')}`);
    if (parsed.prerollMs) lines.push(`  preroll:    ${parsed.prerollMs} ms`);
    if (parsed.broadcast !== undefined) lines.push(`  broadcast:  ${parsed.broadcast ? 'yes' : 'no'} (seekable: ${parsed.seekable ? 'yes' : 'no'})`);
    if (parsed.objects?.length) lines.push(`  objects:    ${parsed.objects.slice(0, 10).join(', ')}`);
  } else if (report.detectedFormat === 'adts') {
    lines.push(`  codec:      AAC ${parsed.profileName ?? ''}`.trim());
    if (parsed.sampleRate) lines.push(`  sample rate: ${parsed.sampleRate} Hz`);
    if (parsed.channels) lines.push(`  channels:   ${parsed.channels}`);
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s, ${parsed.durationBasis})`);
    }
    if (parsed.frameLength) lines.push(`  frame size: ${parsed.frameLength} bytes`);
    if (parsed.estimatedFrameCount) lines.push(`  frames:     ~${parsed.estimatedFrameCount.toLocaleString('en-US')}`);
    if (parsed.averageBitrateKbps) lines.push(`  bitrate:    ~${parsed.averageBitrateKbps} kbps`);
    if (parsed.id3v2Present) lines.push('  ID3v2:      present before the ADTS stream');
  } else if (report.detectedFormat === 'ac3') {
    if (parsed.codec) lines.push(`  codec:      ${parsed.codec}${parsed.bsid !== undefined ? ` (bsid ${parsed.bsid})` : ''}`);
    if (parsed.sampleRate) lines.push(`  sample rate: ${parsed.sampleRate} Hz`);
    if (parsed.channels) lines.push(`  channels:   ${parsed.channels}${parsed.channelMode ? ` (${parsed.channelMode})` : ''}${parsed.lfe ? ', with LFE' : ''}`);
    if (parsed.bitrateKbps) lines.push(`  bitrate:    ${parsed.bitrateKbps} kbps`);
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s, ${parsed.durationBasis})`);
    }
    if (parsed.frameSizeBytes) lines.push(`  frame size: ${parsed.frameSizeBytes} bytes`);
  } else if (report.detectedFormat === 'mpegts') {
    lines.push(`  packet size: ${parsed.packetSize} bytes`);
    lines.push(`  packets:    ${parsed.packetCountScanned} scanned from the bytes read`);
    if (parsed.programs?.length) {
      for (const program of parsed.programs) {
        lines.push(`  program ${program.programNumber}:`);
        for (const stream of program.streams) {
          lines.push(`    - pid ${stream.pid}: ${stream.label}`);
        }
      }
    } else if (parsed.elementaryStreams?.length) {
      lines.push(`  streams:    ${parsed.elementaryStreams.join(', ')}`);
    }
    if (parsed.durationNote) lines.push(`  note:       ${parsed.durationNote}`);
  } else if (report.detectedFormat === 'mpeg') {
    if (parsed.codec) lines.push(`  stream:     ${parsed.codec}`);
    if (parsed.width && parsed.height) lines.push(`  size:       ${parsed.width}x${parsed.height}`);
    if (parsed.frameRateCode !== undefined) lines.push(`  frame rate code: ${parsed.frameRateCode}`);
    if (parsed.aspectRatioCode !== undefined) lines.push(`  aspect code: ${parsed.aspectRatioCode}`);
  } else if (report.detectedFormat === 'riff-other') {
    lines.push(`  RIFF form:  ${parsed.riffForm?.trim() ?? '?'}`);
    if (parsed.chunks?.length) lines.push(`  chunks:     ${parsed.chunks.join(', ')}`);
    lines.push('  note:       this is a RIFF container, but not a WAV or AVI media file');
  } else if (report.detectedFormat === 'unknown') {
    lines.push('  details:    the container is not recognized from its leading bytes');
  } else if (report.detectedFormat === 'mp3') {
    lines.push(`  codec:      ${parsed.version ?? '?'} ${parsed.layer ?? '?'}`);
    if (parsed.durationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.durationSeconds)} (${parsed.durationSeconds.toFixed(2)}s)`);
    }
    if (parsed.sampleRate) lines.push(`  sample rate: ${parsed.sampleRate} Hz`);
    if (parsed.channels) lines.push(`  channels:   ${parsed.channels} (${parsed.channelMode})`);
    if (parsed.bitrateKbps) {
      const label = bitrateLabel(parsed.bitrateKbps);
      lines.push(`  bitrate:    ${parsed.bitrateKbps} kbps (${label}${parsed.vbr ? ', VBR' : ', CBR'})`);
    }
    if (parsed.vbrHeader) lines.push(`  vbr header: ${parsed.vbrHeader}`);
    if (parsed.id3v2Version) lines.push(`  ID3v2:      ${parsed.id3v2Version} (${parsed.id3v2SizeBytes} bytes)`);
    if (parsed.hasId3v1) lines.push('  ID3v1:      present');
  } else if (report.detectedFormat === 'm3u8') {
    // The headline already names the playlist kind, so do not repeat it here.
    if (parsed.version) lines.push(`  HLS version: ${parsed.version}`);
    if (parsed.playlistType) lines.push(`  type:       ${parsed.playlistType}${parsed.hasEndList ? ' (ENDLIST present)' : ''}`);
    if (parsed.kind === 'media') {
      lines.push(`  live:       ${parsed.live ? 'yes — no #EXT-X-ENDLIST, playlist may still grow' : 'no (VOD, #EXT-X-ENDLIST present)'}`);
    }
    if (parsed.segmentCount) {
      // A plain M3U lists tracks rather than HLS segments.
      const noun = parsed.kind === 'plain' ? 'tracks' : 'segments';
      let segLine = `  ${noun}:`.padEnd(14) + `${parsed.segmentCount}`;
      if (parsed.missingDurations) segLine += ` (${parsed.missingDurations} without #EXTINF duration)`;
      lines.push(segLine);
    }
    if (parsed.variantCount) lines.push(`  variants:   ${parsed.variantCount}`);
    if (parsed.totalDurationSeconds !== undefined) {
      lines.push(`  duration:   ${formatDuration(parsed.totalDurationSeconds)} (${parsed.totalDurationSeconds.toFixed(2)}s, sum of #EXTINF)`);
    }
    if (parsed.targetDuration) lines.push(`  target dur: ${parsed.targetDuration}s`);
    if (parsed.mediaSequence !== undefined) lines.push(`  media seq:  ${parsed.mediaSequence}`);
    if (parsed.usesByteRanges) lines.push('  byte ranges: yes — segments are byte-range slices of shared resources');
    if (parsed.discontinuityCount) lines.push(`  discontinuities: ${parsed.discontinuityCount}`);
    if (parsed.initializationSegments) {
      const maps = parsed.initializationSegments.map((m) => m.uri ?? '?').join(', ');
      lines.push(`  init segment: ${maps}`);
    }
    if (parsed.encrypted) {
      lines.push(`  encryption: yes (${(parsed.encryptionMethods ?? []).join(', ')})`);
      for (const key of parsed.keys ?? []) {
        if (!key.method || key.method === 'NONE') continue;
        const where = key.uri ? ` key at ${key.uri}` : ' key uri not in playlist';
        lines.push(`              ${key.method}${key.keyFormat ? ` [${key.keyFormat}]` : ''}${where}`);
      }
      lines.push('              (the key is only declared here — this tool never fetches or applies it)');
    } else {
      lines.push('  encryption: none declared');
    }
    if (parsed.remoteReferences > 0) {
      lines.push(`  references: ${parsed.remoteReferences} remote URI(s) — listed only, never fetched by this tool`);
    }

    if (parsed.variants?.length) {
      lines.push('  variant streams:');
      for (const variant of parsed.variants) {
        const bits = [];
        if (variant.bandwidth) bits.push(`${Math.round(variant.bandwidth / 1000)} kbps`);
        if (variant.resolution) bits.push(variant.resolution);
        if (variant.codecs) bits.push(variant.codecs);
        if (variant.frameRate) bits.push(`${variant.frameRate} fps`);
        if (variant.iframeOnly) bits.push('I-frame only');
        const detail = bits.length > 0 ? ` (${bits.join(', ')})` : '';
        lines.push(`    - ${variant.uri}${detail}`);
      }
    }

    if (parsed.renditions?.length) {
      lines.push('  alternate renditions:');
      for (const rendition of parsed.renditions) {
        const bits = [rendition.type ?? '?', rendition.groupId ? `group=${rendition.groupId}` : undefined,
          rendition.name, rendition.language, rendition.channels ? `${rendition.channels}ch` : undefined,
          rendition.isDefault ? 'default' : undefined]
          .filter(Boolean).join(', ');
        lines.push(`    - ${bits}${rendition.uri ? ` -> ${rendition.uri}` : ' (no URI)'}`);
      }
    }

    if (parsed.segments?.length && parsed.kind !== 'master') {
      const preview = parsed.segments.slice(0, 5);
      lines.push(`  first ${preview.length} ${parsed.kind === 'plain' ? 'track(s)' : 'segment(s)'}:`);
      for (const segment of preview) {
        const bits = [];
        if (segment.duration !== undefined) bits.push(`${segment.duration.toFixed(3)}s`);
        if (segment.byteRange?.length !== undefined) bits.push(`bytes ${segment.byteRange.offset ?? '?'}+${segment.byteRange.length}`);
        if (segment.discontinuity) bits.push('discontinuity');
        if (segment.title) bits.push(`"${segment.title}"`);
        const detail = bits.length > 0 ? ` (${bits.join(', ')})` : '';
        lines.push(`    - ${segment.uri}${detail}`);
      }
      if (parsed.segments.length > preview.length) {
        lines.push(`    ... and ${parsed.segments.length - preview.length} more`);
      }
    }

    if (parsed.unknownTags) {
      const names = Object.keys(parsed.unknownTags).slice(0, 8);
      lines.push(`  unrecognized tags: ${names.join(', ')}`);
    }
  } else {
    lines.push(`  details:    recognized container "${report.detectedFormat}", but no detailed parser produced output`);
  }

  const tags = parsed.tags ?? {};
  const entries = Object.entries(tags).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length > 0) {
    lines.push('  tags:');
    for (const [key, value] of entries) {
      lines.push(`    ${key}: ${String(value)}`);
    }
  }

  return lines.join('\n');
}

const DESCRIPTION = [
  'Identify the real format and technical properties of a local audio or video file by parsing its',
  'container structure, codec headers, or playlist text. Reports container/brand, duration, video and',
  'audio codecs, resolution, frame rate, channels, sample rate, bit depth, bitrate, and embedded tags.',
  '',
  'Supported containers: ISO-BMFF (MP4/MOV/M4A/3GP/HEIC), Matroska and WebM (MKV/MKA), RIFF',
  '(WAV/AVI), Ogg (Vorbis/Opus/FLAC/Theora/Speex), native FLAC, ASF (WMV/WMA), MPEG audio (MP3 with',
  'ID3v2/ID3v1), AAC in ADTS framing, AC-3/E-AC-3 (Dolby Digital), MPEG transport streams (TS/M2TS),',
  'MPEG elementary streams, and M3U/M3U8 playlists. For M3U/M3U8 it reports the playlist kind (plain',
  'M3U, HLS media, or HLS master), segment and variant counts, summed #EXTINF duration, target',
  'duration, VOD vs live, byte ranges, initialization segments, and HLS encryption declarations. It',
  'reads the actual file bytes, so it detects a file whose extension lies.',
  '',
  'Some headerless formats (ADTS, AC-3, MPEG-TS) carry no index, so their duration is an ESTIMATE',
  'derived from the constant frame size and file size; the report labels every such value as an',
  'estimate. A duration is never presented as measured when it was inferred.',
  '',
  'READ-ONLY AND ADVISORY — TALK, DO NOT ACT. This tool only inspects and reports. It never writes,',
  'copies, moves, renames, deletes, transcodes, extracts, converts, or plays media, and it does not',
  'invoke ffmpeg or any external program. It also performs NO NETWORK ACCESS: the segment and variant',
  'URIs inside an M3U8 are reported as references only and are never fetched, downloaded, decrypted,',
  'concatenated, or assembled into a media file, even when they are http(s) URLs. Never present',
  'playlist contents as if the referenced media had been retrieved or verified. After you report the',
  'findings, STOP: state what the file is in plain language and let the user decide what to do next.',
  'Do not start follow-up work on the file — no conversion, trimming, extraction, tagging,',
  're-encoding, downloading, uploading, or cleanup — unless the user separately and explicitly asks',
  'for that specific action. Do not call this tool repeatedly over a directory to stage a batch',
  'operation; inspect only the files the user actually asked about.',
].join(' ');

/**
 * Register the `inspect_media` tool.
 * @param {object} ctx - registrant context carrying the tool registry
 * @param {object} config - deployment configuration
 */

export async function inspectMediaFile(absolutePath, { headBytes = DEFAULT_HEAD_BYTES, includeTags = true } = {}) {
  const extension = extname(absolutePath).toLowerCase();
  const cappedHead = Number.isFinite(headBytes) && headBytes > 0
    ? Math.min(Math.floor(headBytes), 16 * 1024 * 1024)
    : DEFAULT_HEAD_BYTES;

  const { buffer, size, headBytes: readHead, tail } = await readSlices(absolutePath, cappedHead);
  const format = sniffFormat(buffer);

  let parsed;
  if (format === 'iso-bmff') {
    try {
      parsed = parseIsoBmff(buffer);
    } catch (error) {
      if (tail.length > 0) {
        parsed = parseIsoBmff(Buffer.concat([buffer, tail]));
      } else {
        throw error;
      }
    }
  } else if (format === 'mp3') {
    parsed = parseMp3(buffer.length + tail.length <= 64 * 1024 * 1024 ? Buffer.concat([buffer, tail]) : buffer);
    if (parsed.note === 'no valid MPEG audio frame header found' && tail.length > 0) {
      parsed = parseMp3(Buffer.concat([buffer, tail]));
    }
  } else if (format === 'm3u8') {
    parsed = parseM3u8(tail.length > 0 ? Buffer.concat([buffer, tail]) : buffer);
  } else if (format === 'matroska') {
    try {
      parsed = parseMatroska(buffer);
    } catch (error) {
      if (tail.length > 0) parsed = parseMatroska(Buffer.concat([buffer, tail]));
      else throw error;
    }
  } else if (format === 'wav' || format === 'avi' || format === 'riff-other') {
    parsed = parseRiff(buffer);
  } else if (format === 'flac') {
    parsed = parseFlac(buffer);
  } else if (format === 'ogg') {
    parsed = parseOgg(buffer, parseFlacStreamInfo);
  } else if (format === 'asf') {
    parsed = parseAsf(buffer, size);
  } else if (format === 'adts') {
    parsed = parseAdts(buffer, size);
  } else if (format === 'ac3') {
    parsed = parseAc3(buffer, size);
  } else if (format === 'mpegts') {
    parsed = parseMpegTs(buffer, size);
  } else if (format === 'mpeg') {
    parsed = parseMpegElementary(buffer);
  } else {
    parsed = undefined;
  }

  if (parsed && includeTags === false) delete parsed.tags;
  if (parsed && parsed.container === undefined && format !== 'm3u8') {
    parsed.container = format;
  }

  const expected = EXPECTED_EXTENSIONS[format];
  const extensionMismatch = expected ? !expected.includes(extension) : false;
  const entry = {
    path: absolutePath,
    ok: true,
    detectedFormat: format,
    summary: parsed ? summarize(format, parsed) : `unrecognized container (${format})`,
    fileSizeBytes: size,
    extension,
    extensionMismatch,
    truncatedInspection: size > readHead,
    inspectedHeadBytes: readHead,
    details: parsed ?? null,
  };
  return { ...entry, report: renderReport(entry) };
}

export { readSlices, sniffFormat, summarize, renderReport, EXPECTED_EXTENSIONS };
