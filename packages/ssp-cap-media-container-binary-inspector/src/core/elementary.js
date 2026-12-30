/**
 * Elementary and transport stream parsers:
 *   - AAC in ADTS framing
 *   - AC-3 and E-AC-3 (Dolby Digital) syncframes
 *   - MPEG transport stream (TS/M2TS)
 *   - MPEG elementary video/audio start codes
 *
 * These formats are "headerless": there is no container index, so duration has
 * to be derived from the constant frame rate implied by the header. Each parser
 * therefore reports how it obtained the duration so the estimate is never
 * presented as a measured value.
 *
 * Pure Node: reads only, never writes.
 */

/** AAC sample-rate table indexed by the 4-bit samplingFrequencyIndex. */
const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350, 0, 0, 0];

/** AAC channel configurations (index -> channel count). */
const AAC_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 0, 0, 0, 0, 0];

/** AAC audio object types. */
const AAC_PROFILES = { 1: 'Main', 2: 'LC', 3: 'SSR', 4: 'LTP', 5: 'HE-AAC (SBR)', 29: 'HE-AACv2 (PS)' };

/**
 * Parse an ADTS header at `offset`.
 * ADTS: syncword(12) ID(1) layer(2) protectionAbsent(1) profile(2)
 *       samplingFrequencyIndex(4) private(1) channelConfig(3) ...
 * @returns {object|undefined}
 */
export function parseAdtsHeader(buffer, offset) {
  if (offset + 7 > buffer.length) return undefined;
  // Syncword is 12 set bits: 0xFF followed by 0xF0 in the top nibble.
  if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xf0) !== 0xf0) return undefined;

  const protectionAbsent = buffer[offset + 1] & 0x1;
  const profile = ((buffer[offset + 2] >> 6) & 0x3) + 1;
  const sampleRateIndex = (buffer[offset + 2] >> 2) & 0xf;
  const channelConfig = ((buffer[offset + 2] & 0x1) << 2) | ((buffer[offset + 3] >> 6) & 0x3);

  const sampleRate = AAC_SAMPLE_RATES[sampleRateIndex];
  if (!sampleRate) return undefined;

  // Frame length is 13 bits spanning bytes 3-5.
  const frameLength = ((buffer[offset + 3] & 0x3) << 11) | (buffer[offset + 4] << 3) | ((buffer[offset + 5] >> 5) & 0x7);
  if (frameLength < 7) return undefined;

  // Number of AAC frames per ADTS frame minus one (usually 0).
  const rawDataBlocks = buffer[offset + 6] & 0x3;

  return {
    codec: 'AAC',
    profile,
    profileName: AAC_PROFILES[profile],
    sampleRateIndex,
    sampleRate,
    channelConfig,
    channels: AAC_CHANNELS[channelConfig] || undefined,
    frameLength,
    crcPresent: protectionAbsent === 0,
    rawDataBlocks: rawDataBlocks + 1,
    headerLength: protectionAbsent === 1 ? 7 : 9,
  };
}

/**
 * Parse an AAC/ADTS stream.
 * @param {Buffer} buffer - the file head
 * @param {number} fileSize - total file size, for duration estimation
 */
export function parseAdts(buffer, fileSize) {
  const result = { container: 'ADTS (AAC)', tags: {}, warnings: [] };

  // A file may begin with an ID3v2 tag; skip it to reach the first syncword.
  let start = 0;
  if (buffer.length >= 10 && buffer.toString('latin1', 0, 3) === 'ID3') {
    const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    start = 10 + size;
    result.id3v2Present = true;
  }

  let header;
  let offset = start;
  const limit = Math.min(buffer.length - 7, start + 65536);
  for (; offset <= limit; offset += 1) {
    const candidate = parseAdtsHeader(buffer, offset);
    if (!candidate) continue;
    // Confirm the frame chain: the next frame must begin where this one ends.
    const next = parseAdtsHeader(buffer, offset + candidate.frameLength);
    if (next && next.sampleRate === candidate.sampleRate && next.channelConfig === candidate.channelConfig) {
      candidate.validated = true;
      header = candidate;
      break;
    }
    if (!header) header = candidate;
  }

  if (!header) throw new Error('no valid ADTS frame header found');

  Object.assign(result, header);
  result.firstFrameOffset = offset;
  result.aacFramesPerAdtsFrame = header.rawDataBlocks;

  // 1024 samples per AAC frame (2048 for the rare rawDataBlocks > 1 case).
  const samplesPerFrame = 1024;
  const audioBytes = fileSize - offset;
  if (header.frameLength > 0) {
    const frameCount = audioBytes / header.frameLength;
    result.estimatedFrameCount = Math.floor(frameCount);
    const totalRawBlocks = frameCount * header.rawDataBlocks;
    result.durationSeconds = (totalRawBlocks * samplesPerFrame) / header.sampleRate;
    result.durationBasis = 'estimated from the constant ADTS frame length and the file size';
    result.averageBitrateKbps = Math.round((audioBytes * 8) / result.durationSeconds / 1000);
    if (!header.validated) {
      result.warnings.push('the second ADTS frame did not line up with the first; the duration estimate is less reliable');
    }
  }

  return result;
}

/** AC-3 sample rate codes indexed by fscod. */
const AC3_SAMPLE_RATES = { 0: 48000, 1: 44100, 2: 32000 };

/** AC-3 nominal bitrates indexed by frmsizecod >> 1, in kbps. */
const AC3_BITRATES = [
  32, 32, 40, 40, 48, 48, 56, 56, 64, 64, 80, 80, 96, 96, 112, 112,
  128, 128, 160, 160, 192, 192, 224, 224, 256, 256, 320, 320, 384, 384,
  448, 448, 512, 512, 576, 576, 640, 640,
];

/** AC-3 channel modes indexed by acmod. */
const AC3_CHANNEL_MODES = [
  { name: '1+1 (dual mono)', channels: 2 },
  { name: '1/0 (mono)', channels: 1 },
  { name: '2/0 (stereo)', channels: 2 },
  { name: '3/0', channels: 3 },
  { name: '2/1', channels: 3 },
  { name: '3/1', channels: 4 },
  { name: '2/2', channels: 4 },
  { name: '3/2 (5.1)', channels: 6 },
];

/**
 * Parse an AC-3 syncframe header.
 * Syncword 0x0B77, then crc1(16) fscod(2) frmsizecod(6) ...
 */
export function parseAc3Header(buffer, offset) {
  if (offset + 8 > buffer.length) return undefined;
  if (buffer[offset] !== 0x0b || buffer[offset + 1] !== 0x77) return undefined;

  const fscod = (buffer[offset + 4] >> 6) & 0x3;
  const frmsizecod = buffer[offset + 4] & 0x3f;
  const bsid = (buffer[offset + 5] >> 3) & 0x1f;
  const bsmod = buffer[offset + 5] & 0x7;
  const acmod = (buffer[offset + 6] >> 5) & 0x7;
  const lfeon = (buffer[offset + 6] >> 2) & 0x1;

  if (fscod === 3) return undefined; // reserved: not a valid AC-3 frame
  const sampleRate = AC3_SAMPLE_RATES[fscod];
  const bitrateKbps = AC3_BITRATES[frmsizecod >> 1];
  if (!sampleRate || !bitrateKbps) return undefined;

  // Frame size in 16-bit words. The A/52 table has one entry per bitrate (38
  // rows), so it is indexed by frmsizecod >> 1 — the low bit only selects
  // between the two nominal rates that share the same frame size.
  const frameSizeWords = AC3_FRAME_SIZE_TABLE[fscod]?.[frmsizecod >> 1];
  const mode = AC3_CHANNEL_MODES[acmod];

  return {
    codec: bsid <= 8 ? 'AC-3' : 'E-AC-3 (or AC-3 with an extended bsid)',
    bsid,
    bsmod,
    sampleRate,
    bitrateKbps,
    acmod,
    channelMode: mode?.name,
    channels: mode ? mode.channels + (lfeon ? 1 : 0) : undefined,
    lfe: Boolean(lfeon),
    frameSizeBytes: frameSizeWords ? frameSizeWords * 2 : undefined,
  };
}

/**
 * AC-3 frame size table, in 16-bit words, indexed [fscod][frmsizecod].
 * This is the standard table from ATSC A/52.
 */
const AC3_FRAME_SIZE_TABLE = {
  0: [ // 48 kHz
    64, 64, 80, 80, 96, 96, 112, 112, 128, 128, 160, 160, 192, 192, 224, 224,
    256, 256, 320, 320, 384, 384, 448, 448, 512, 512, 640, 640, 768, 768, 896, 896,
    1024, 1024, 1152, 1152, 1280, 1280,
  ],
  1: [ // 44.1 kHz
    69, 70, 87, 88, 104, 105, 121, 122, 139, 140, 174, 175, 208, 209, 243, 244,
    278, 279, 348, 349, 417, 418, 487, 488, 557, 558, 696, 697, 835, 836, 975, 976,
    1114, 1115, 1253, 1254, 1393, 1394,
  ],
  2: [ // 32 kHz
    96, 96, 120, 120, 144, 144, 168, 168, 192, 192, 240, 240, 288, 288, 336, 336,
    384, 384, 480, 480, 576, 576, 672, 672, 768, 768, 960, 960, 1152, 1152, 1344, 1344,
    1536, 1536, 1728, 1728, 1920, 1920,
  ],
};

/**
 * Parse an AC-3 / E-AC-3 stream.
 * @param {Buffer} buffer - the file head
 * @param {number} fileSize - total file size
 */
export function parseAc3(buffer, fileSize) {
  const result = { container: 'AC-3 (Dolby Digital)', tags: {}, warnings: [] };

  let header;
  let offset = 0;
  const limit = Math.min(buffer.length - 8, 65536);
  for (; offset <= limit; offset += 1) {
    const candidate = parseAc3Header(buffer, offset);
    if (!candidate) continue;
    if (candidate.frameSizeBytes) {
      const next = parseAc3Header(buffer, offset + candidate.frameSizeBytes);
      if (next && next.sampleRate === candidate.sampleRate) candidate.validated = true;
    }
    header = candidate;
    break;
  }

  if (!header) throw new Error('no valid AC-3 syncframe found');
  Object.assign(result, header);
  result.container = header.codec.startsWith('E-AC-3') ? 'AC-3 family (Dolby Digital)' : 'AC-3 (Dolby Digital)';
  result.firstFrameOffset = offset;

  if (header.frameSizeBytes) {
    const audioBytes = fileSize - offset;
    const frameCount = audioBytes / header.frameSizeBytes;
    result.estimatedFrameCount = Math.floor(frameCount);
    // Every AC-3 syncframe carries exactly 1536 samples at the 48 kHz clock.
    const samplesPerFrame = 1536;
    result.durationSeconds = (frameCount * samplesPerFrame) / header.sampleRate;
    result.durationBasis = 'estimated from the constant AC-3 frame size and the file size';
    if (header.bitrateKbps) result.averageBitrateKbps = header.bitrateKbps;
    if (!header.validated) {
      result.warnings.push('the second AC-3 syncframe did not line up; the duration estimate is less reliable');
    }
  }

  return result;
}

/**
 * MPEG transport stream: detect and describe the programs and streams.
 * A TS is a sequence of fixed 188-byte packets starting with 0x47.
 * @param {Buffer} buffer - the file head
 * @param {number} fileSize - total file size
 */
export function parseMpegTs(buffer, fileSize) {
  const result = {
    container: 'MPEG-TS',
    tags: {},
    warnings: [],
    programs: [],
    streamTypes: {},
  };

  // Detect the packet size: 188 (TS), 192 (M2TS with a 4-byte timecode), or 204.
  let packetSize = 0;
  let startOffset = 0;
  for (const candidate of [188, 192, 204]) {
    const probeStart = candidate === 192 ? 4 : 0;
    if (buffer.length > probeStart + candidate * 3
      && buffer[probeStart] === 0x47
      && buffer[probeStart + candidate] === 0x47
      && buffer[probeStart + candidate * 2] === 0x47) {
      packetSize = candidate;
      startOffset = probeStart;
      break;
    }
  }
  if (!packetSize) throw new Error('no 188/192/204-byte MPEG-TS packet sync pattern found');

  result.packetSize = packetSize;
  if (packetSize === 192) {
    result.warning192 = 'M2TS layout: each 188-byte packet is preceded by a 4-byte timecode';
    result.warnings.push('this is an M2TS (192-byte packet) file, common on Blu-ray');
  }

  // TS_STREAM_TYPES from ISO/IEC 13818-1.
  const STREAM_TYPES = {
    0x01: 'MPEG-1 Video', 0x02: 'MPEG-2 Video', 0x03: 'MPEG-1 Audio', 0x04: 'MPEG-2 Audio',
    0x0f: 'AAC (ADTS)', 0x10: 'MPEG-4 Video', 0x11: 'AAC (LATM)', 0x15: 'Metadata',
    0x1b: 'H.264/AVC', 0x1c: 'AAC (raw)', 0x24: 'H.265/HEVC', 0x42: 'AVS Video',
    0x81: 'AC-3', 0x82: 'DTS', 0x86: 'SCTE-35', 0x87: 'E-AC-3',
  };

  const pmtPids = new Set();
  const streams = new Map(); // pid -> {type}
  let packetCount = 0;

  const maxPackets = Math.min(Math.floor((buffer.length - startOffset) / packetSize), 20000);

  for (let i = 0; i < maxPackets; i += 1) {
    const base = startOffset + i * packetSize;
    if (buffer[base] !== 0x47) continue;
    packetCount += 1;

    const payloadStartIndicator = (buffer[base + 1] & 0x40) !== 0;
    const pid = ((buffer[base + 1] & 0x1f) << 8) | buffer[base + 2];
    const adaptationFieldControl = (buffer[base + 3] >> 4) & 0x3;
    const hasPayload = adaptationFieldControl === 1 || adaptationFieldControl === 3;
    if (!hasPayload) continue;

    let payloadOffset = base + 4;
    if (adaptationFieldControl === 3) {
      const adaptationLength = buffer[payloadOffset];
      payloadOffset += 1 + adaptationLength;
    }
    if (payloadOffset >= base + packetSize) continue;

    if (pid === 0 && payloadStartIndicator) {
      // Program Association Table: program number -> PMT PID.
      // Section layout from sectionStart:
      //   tableId(1) sectionLength(2) transportStreamId(2) version(1)
      //   sectionNumber(1) lastSectionNumber(1) then 4-byte entries, then CRC32.
      // sectionLength counts everything after the length field, so the section
      // ends at sectionStart + 3 + sectionLength.
      const sectionStart = payloadOffset + 1 + buffer[payloadOffset]; // skip pointer_field
      if (sectionStart + 8 < base + packetSize && buffer[sectionStart] === 0x00) {
        const sectionLength = ((buffer[sectionStart + 1] & 0x0f) << 8) | buffer[sectionStart + 2];
        const sectionEnd = sectionStart + 3 + sectionLength;
        // The last 4 bytes of the section are the CRC32, which carries no entries.
        const entriesEnd = sectionEnd - 4;
        for (let p = sectionStart + 8; p + 4 <= entriesEnd; p += 4) {
          const programNumber = (buffer[p] << 8) | buffer[p + 1];
          const pmtPid = ((buffer[p + 2] & 0x1f) << 8) | buffer[p + 3];
          if (programNumber !== 0) pmtPids.add(pmtPid);
        }
      }
    } else if (pmtPids.has(pid) && payloadStartIndicator) {
      // Program Map Table: list the elementary streams.
      // Layout from sectionStart: tableId(1) sectionLength(2) programNumber(2)
      // version(1) sectionNumber(1) lastSection(1) PCR_PID(2) programInfoLength(2)
      // then 5-byte-per-stream entries, then CRC32.
      const sectionStart = payloadOffset + 1 + buffer[payloadOffset];
      if (sectionStart + 12 < base + packetSize && buffer[sectionStart] === 0x02) {
        const sectionLength = ((buffer[sectionStart + 1] & 0x0f) << 8) | buffer[sectionStart + 2];
        const sectionEnd = sectionStart + 3 + sectionLength;
        const entriesEnd = sectionEnd - 4;
        const programNumber = (buffer[sectionStart + 3] << 8) | buffer[sectionStart + 4];

        const programStreams = [];
        const programInfoLength = ((buffer[sectionStart + 10] & 0x0f) << 8) | buffer[sectionStart + 11];
        let p = sectionStart + 12 + programInfoLength;
        while (p + 5 <= entriesEnd) {
          const streamType = buffer[p];
          const elementaryPid = ((buffer[p + 1] & 0x1f) << 8) | buffer[p + 2];
          const infoLength = ((buffer[p + 3] & 0x0f) << 8) | buffer[p + 4];
          const label = STREAM_TYPES[streamType] ?? `type 0x${streamType.toString(16)}`;
          programStreams.push({ streamType, label, pid: elementaryPid });
          streams.set(elementaryPid, { type: streamType, label });
          result.streamTypes[streamType] = label;
          p += 5 + infoLength;
        }

        result.programs.push({ programNumber, streams: programStreams });
      }
    }
  }

  result.packetCountScanned = packetCount;
  if (result.programs.length === 0) {
    result.warnings.push('no Program Map Table found in the bytes read; program details are unavailable');
  }

  const labels = [...new Set([...streams.values()].map((s) => s.label))];
  if (labels.length > 0) result.elementaryStreams = labels;

  const videoLabel = labels.find((l) => /Video|AVC|HEVC/.test(l));
  const audioLabel = labels.find((l) => /Audio|AAC|AC-3|DTS/.test(l));
  if (videoLabel) result.video = { codec: videoLabel };
  if (audioLabel) result.audio = { codec: audioLabel };

  // Duration needs the PCR/PTS timeline; a head-only read cannot measure it.
  result.durationNote =
    'MPEG-TS duration requires walking the PCR/PTS timeline across the whole file, which a head-only read cannot do';

  const bitrateFromSize = fileSize > 0 ? Math.round((fileSize * 8) / 1000) : undefined;
  if (bitrateFromSize) result.totalKilobits = bitrateFromSize;

  return result;
}

/**
 * MPEG elementary stream detection (video or audio start codes).
 * @param {Buffer} buffer - the file head
 */
export function parseMpegElementary(buffer) {
  const result = { container: 'MPEG elementary stream', tags: {}, warnings: [] };

  // The first start code identifies the stream.
  let offset = 0;
  while (offset + 4 <= buffer.length && offset < 65536) {
    if (buffer[offset] === 0x00 && buffer[offset + 1] === 0x00 && buffer[offset + 2] === 0x01) {
      const code = buffer[offset + 3];
      if (code === 0xb3) {
        result.codec = 'MPEG-1/2 Video';
        // Sequence header: 12-bit width, 12-bit height.
        const width = (buffer[offset + 4] << 4) | (buffer[offset + 5] >> 4);
        const height = ((buffer[offset + 5] & 0x0f) << 8) | buffer[offset + 6];
        result.width = width;
        result.height = height;
        result.aspectRatioCode = (buffer[offset + 7] >> 4) & 0xf;
        result.frameRateCode = buffer[offset + 7] & 0xf;
        result.video = { codec: 'MPEG-1/2 Video', width, height };
        break;
      }
      if (code === 0xba) {
        result.codec = 'MPEG Program Stream';
        result.container = 'MPEG-PS';
        break;
      }
      if (code >= 0xc0 && code <= 0xdf) {
        result.codec = 'MPEG Audio';
        result.container = 'MPEG audio elementary stream';
        break;
      }
      offset += 4;
      continue;
    }
    offset += 1;
  }

  if (!result.codec) result.warnings.push('no recognized MPEG start code found');
  return result;
}
