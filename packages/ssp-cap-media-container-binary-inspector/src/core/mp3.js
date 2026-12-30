/**
 * MP3 (MPEG-1/2/2.5 Audio Layer I-III) parser.
 *
 * Reads ID3v2 tags, ID3v1 tags, the first valid MPEG frame header, and an
 * optional Xing/Info/VBRI header for exact duration. Pure Node: no ffmpeg,
 * no native bindings, no writes.
 */

/** MPEG audio bitrate tables, indexed by [versionGroup][layer][bitrateIndex]. */
const BITRATES = {
  // MPEG 1
  1: {
    1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, -1],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, -1],
    3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, -1],
  },
  // MPEG 2 / 2.5
  2: {
    1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, -1],
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
    3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
  },
};

/** Sample rates in Hz, indexed by [versionGroup][sampleRateIndex]. */
const SAMPLE_RATES = {
  1: [44100, 48000, 32000, -1],
  2: [22050, 24000, 16000, -1],
  25: [11025, 12000, 8000, -1],
};

/** Samples per frame, indexed by [versionGroup][layer]. */
const SAMPLES_PER_FRAME = {
  1: { 1: 384, 2: 1152, 3: 1152 },
  2: { 1: 384, 2: 1152, 3: 576 },
  25: { 1: 384, 2: 1152, 3: 576 },
};

const LAYER_NAMES = { 1: 'Layer I', 2: 'Layer II', 3: 'Layer III' };

/** Decode a 4-byte ID3v2 syncsafe integer (7 bits per byte). */
function readSyncSafe(buffer, offset) {
  return (
    ((buffer[offset] & 0x7f) << 21) |
    ((buffer[offset + 1] & 0x7f) << 14) |
    ((buffer[offset + 2] & 0x7f) << 7) |
    (buffer[offset + 3] & 0x7f)
  );
}

/** Strip trailing NULs from a decoded string. */
function trimNul(value) {
  return value.replace(/\0+$/g, '').replace(/^\0+/g, '');
}

/** Decode text honouring the ID3v2 encoding byte (0=latin1,1=utf16,2=utf16be,3=utf8). */
function decodeText(buffer, start, end, encoding) {
  if (end <= start) return '';
  const slice = buffer.subarray(start, end);
  if (encoding === 0) return trimNul(slice.toString('latin1'));
  if (encoding === 1) {
    // UTF-16 with BOM.
    if (slice.length >= 2) {
      const bom = slice.readUInt16BE(0);
      if (bom === 0xfffe) return trimNul(slice.subarray(2).swap16().toString('utf16le'));
      if (bom === 0xfeff) return trimNul(slice.subarray(2).toString('utf16le'));
    }
    return trimNul(slice.toString('utf16le'));
  }
  if (encoding === 2) return trimNul(slice.swap16().toString('utf16le'));
  return trimNul(slice.toString('utf8'));
}

/** Read an extended header size if the ID3v2 header requests one. */
function id3v2BodyStart(buffer, tagEnd, flags, major) {
  let offset = 10;
  if (flags & 0x40) {
    // Extended header present.
    if (major === 4) offset += readSyncSafe(buffer, offset);
    else offset += buffer.readUInt32BE(offset) + 4;
  }
  if (flags & 0x80) return { bodyStart: offset, unsynchronised: true };
  return { bodyStart: offset, unsynchronised: false, tagEnd };
}

/** Remove unsynchronisation (0xFF 0x00 -> 0xFF) from a tag body. */
function deunsynchronise(slice) {
  const out = Buffer.allocUnsafe(slice.length);
  let written = 0;
  for (let i = 0; i < slice.length; i += 1) {
    out[written++] = slice[i];
    if (slice[i] === 0xff && slice[i + 1] === 0x00) i += 1;
  }
  return out.subarray(0, written);
}

/** Map ID3v2 frame IDs to friendly tag names, per major version. */
const FRAME_NAMES_V3 = {
  TIT2: 'title', TPE1: 'artist', TPE2: 'albumArtist', TALB: 'album',
  TDRC: 'year', TYER: 'year', TCON: 'genre', TRCK: 'trackNumber',
  TPOS: 'discNumber', TCOM: 'composer', TENC: 'encodedBy', TSSE: 'encoder',
  COMM: 'comment', TCOP: 'copyright', TBPM: 'bpm', TLEN: 'lengthMs',
  APIC: 'coverArt', USLT: 'lyrics', TPE3: 'conductor', TPUB: 'publisher',
  TSRC: 'isrc', TIT1: 'contentGroup', TIT3: 'subtitle', TLAN: 'language',
  WOAR: 'artistUrl', TXXX: 'userText',
};

/**
 * Parse the ID3v2 tag at the file head.
 * @returns {{ size: number, version: string, tags: object }}
 */
function parseId3v2(buffer) {
  const major = buffer.readUInt8(3);
  const revision = buffer.readUInt8(4);
  const flags = buffer.readUInt8(5);
  const declaredSize = readSyncSafe(buffer, 6);
  const tagEnd = Math.min(10 + declaredSize, buffer.length);

  const { bodyStart, unsynchronised } = id3v2BodyStart(buffer, tagEnd, flags, major);
  const tags = {};

  let body = buffer.subarray(bodyStart, tagEnd);
  if (unsynchronised) body = deunsynchronise(body);

  // ID3v2.2 uses 3-character frame IDs and 3-byte sizes.
  const idLength = major === 2 ? 3 : 4;
  const sizeLength = major === 2 ? 3 : 4;

  let offset = 0;
  while (offset + idLength + sizeLength <= body.length) {
    // Stop at padding (zero bytes).
    if (body[offset] === 0) break;

    const frameId = body.toString('latin1', offset, offset + idLength);
    if (!/^[A-Z0-9]{3,4}$/.test(frameId)) break;

    let frameSize;
    if (major === 2) {
      frameSize = (body[offset + 3] << 16) | (body[offset + 4] << 8) | body[offset + 5];
    } else if (major === 4) {
      frameSize = readSyncSafe(body, offset + 4);
    } else {
      frameSize = body.readUInt32BE(offset + 4);
    }

    const frameFlags = major === 2 ? 0 : body.readUInt16BE(offset + idLength + sizeLength);
    const headerSize = idLength + sizeLength + (major === 2 ? 0 : 2);
    const dataStart = offset + headerSize;
    const dataEnd = dataStart + frameSize;

    if (frameSize <= 0 || dataEnd > body.length) break;

    // Compression/encryption/data-length-indicator flags make the frame unreadable here.
    if (!(frameFlags & 0x00c0)) {
      const encoding = body[dataStart];
      const name = FRAME_NAMES_V3[frameId] ?? (major === 2 ? undefined : frameId);

      if (frameId === 'APIC' || frameId === 'PIC') {
        tags.coverArt = `<image data, ${Math.max(0, frameSize - 1)} bytes>`;
      } else if (frameId === 'COMM' || frameId === 'COM' || frameId === 'USLT' || frameId === 'ULT') {
        // Skip encoding + 3-byte language + description terminator.
        let cursor = dataStart + 4;
        const terminatorLength = encoding === 1 || encoding === 2 ? 2 : 1;
        while (cursor + terminatorLength <= dataEnd) {
          const isTerminator =
            terminatorLength === 1 ? body[cursor] === 0 : body[cursor] === 0 && body[cursor + 1] === 0;
          cursor += terminatorLength;
          if (isTerminator) break;
        }
        const text = decodeText(body, cursor, dataEnd, encoding);
        if (text) tags[name ?? (frameId.startsWith('COMM') || frameId === 'COM' ? 'comment' : 'lyrics')] = text;
      } else if (frameId === 'TXXX' || frameId === 'TXX') {
        let cursor = dataStart + 1;
        const terminatorLength = encoding === 1 || encoding === 2 ? 2 : 1;
        const descStart = cursor;
        while (cursor + terminatorLength <= dataEnd) {
          const isTerminator =
            terminatorLength === 1 ? body[cursor] === 0 : body[cursor] === 0 && body[cursor + 1] === 0;
          cursor += terminatorLength;
          if (isTerminator) break;
        }
        const description = decodeText(body, descStart, cursor - terminatorLength, encoding);
        const value = decodeText(body, cursor, dataEnd, encoding);
        if (value) tags[description ? `userText:${description}` : 'userText'] = value;
      } else if (frameId.startsWith('T') || frameId === 'TT2' || frameId === 'TP1' || frameId === 'TAL') {
        const text = decodeText(body, dataStart + 1, dataEnd, encoding);
        if (text && name) tags[name] = text;
      }
    }

    offset = dataEnd;
  }

  return { size: tagEnd, version: `2.${major}.${revision}`, tags };
}

/** Parse an ID3v1/ID3v1.1 tag from the last 128 bytes. */
function parseId3v1(buffer) {
  if (buffer.length < 128) return undefined;
  const start = buffer.length - 128;
  if (buffer.toString('latin1', start, start + 3) !== 'TAG') return undefined;

  const read = (from, length) => trimNul(buffer.toString('latin1', start + from, start + from + length));
  const tags = {};
  const title = read(3, 30);
  const artist = read(33, 30);
  const album = read(63, 30);
  const year = read(93, 4);
  const comment = read(97, 30);

  if (title) tags.title = title;
  if (artist) tags.artist = artist;
  if (album) tags.album = album;
  if (year) tags.year = year;
  if (comment) tags.comment = comment;

  // ID3v1.1 stores the track number in the last comment byte.
  const commentFieldStart = start + 97;
  if (buffer[commentFieldStart + 28] === 0) {
    const track = buffer[commentFieldStart + 29];
    if (track > 0) tags.trackNumber = String(track);
  }

  const genreIndex = buffer[start + 127];
  return { tags, genreIndex };
}

/** Standard ID3v1 genre list (first 80 entries cover the common cases). */
const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop',
  'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock',
  'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack',
  'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance',
  'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
];

/**
 * Parse a 4-byte MPEG audio frame header at `offset`.
 * @returns {object|undefined} frame description, or undefined if not a valid header
 */
export function parseFrameHeader(buffer, offset) {
  if (offset + 4 > buffer.length) return undefined;
  const header = buffer.readUInt32BE(offset);

  // Frame sync: 11 set bits. The mask result is coerced back to unsigned
  // because JS bitwise operators yield signed 32-bit values, which would
  // never equal the (positive) literal 0xffe00000.
  if (((header & 0xffe00000) >>> 0) !== 0xffe00000) return undefined;

  const versionBits = (header >> 19) & 0x3;
  const layerBits = (header >> 17) & 0x3;
  const bitrateIndex = (header >> 12) & 0xf;
  const sampleRateIndex = (header >> 10) & 0x3;
  const padding = (header >> 9) & 0x1;
  const channelMode = (header >> 6) & 0x3;

  if (versionBits === 1) return undefined; // reserved
  if (layerBits === 0) return undefined; // reserved
  if (bitrateIndex === 0 || bitrateIndex === 15) return undefined; // free/bad
  if (sampleRateIndex === 3) return undefined; // reserved

  const versionGroup = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 25;
  const versionName = versionBits === 3 ? 'MPEG-1' : versionBits === 2 ? 'MPEG-2' : 'MPEG-2.5';
  const layer = 4 - layerBits; // bits 3->Layer I, 2->Layer II, 1->Layer III

  const bitrate = BITRATES[versionGroup === 1 ? 1 : 2][layer][bitrateIndex] * 1000;
  const sampleRate = SAMPLE_RATES[versionGroup][sampleRateIndex];
  const samplesPerFrame = SAMPLES_PER_FRAME[versionGroup][layer];

  // Layer I frames are measured in 4-byte slots; Layers II/III in bytes.
  let frameLength;
  if (layer === 1) {
    frameLength = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else {
    const coefficient = versionGroup === 1 ? 144 : 72;
    frameLength = Math.floor((coefficient * bitrate) / sampleRate) + padding;
  }

  return {
    version: versionName,
    versionGroup,
    layer,
    layerName: LAYER_NAMES[layer],
    bitrate,
    bitrateKbps: bitrate / 1000,
    sampleRate,
    padding: Boolean(padding),
    channelMode,
    channelModeName: ['Stereo', 'Joint stereo', 'Dual channel', 'Mono'][channelMode],
    channels: channelMode === 3 ? 1 : 2,
    samplesPerFrame,
    frameLength,
    crcProtected: ((header >> 16) & 0x1) === 0,
  };
}

/** Find the first valid MPEG frame by scanning for a plausible header. */
function findFirstFrame(buffer, start) {
  const limit = Math.min(buffer.length - 4, start + 65536);
  for (let offset = start; offset <= limit; offset += 1) {
    const frame = parseFrameHeader(buffer, offset);
    if (!frame) continue;
    // Confirm by checking that the next frame's sync lands where predicted.
    const next = parseFrameHeader(buffer, offset + frame.frameLength);
    if (next) return { frame, offset, validated: true };
    return { frame, offset, validated: false };
  }
  return undefined;
}

/** Parse a Xing/Info (or VBRI) header inside the first frame. */
function parseVbrHeader(buffer, frameOffset, frame) {
  const candidates = [];
  // Xing/Info sits after the side-information block, which depends on version+mode.
  const sideInfo = frame.versionGroup === 1
    ? frame.channels === 1 ? 17 : 32
    : frame.channels === 1 ? 9 : 17;
  candidates.push(frameOffset + 4 + (frame.crcProtected ? 2 : 0) + sideInfo);
  // VBRI always sits 32 bytes after the frame header.
  candidates.push(frameOffset + 4 + 32);

  for (const position of candidates) {
    if (position + 8 > buffer.length) continue;
    const marker = buffer.toString('latin1', position, position + 4);

    if (marker === 'Xing' || marker === 'Info') {
      const flags = buffer.readUInt32BE(position + 4);
      // Field order per the Xing/Info spec is frames, bytes, TOC, quality —
      // each present only when its flag bit is set.
      let cursor = position + 8;
      const result = { kind: marker, hasToc: Boolean(flags & 0x1), isCbr: marker === 'Info' };
      if (flags & 0x2 && cursor + 4 <= buffer.length) {
        result.frameCount = buffer.readUInt32BE(cursor);
        cursor += 4;
      }
      if (flags & 0x4 && cursor + 4 <= buffer.length) {
        result.byteCount = buffer.readUInt32BE(cursor);
        cursor += 4;
      }
      if (flags & 0x1) {
        result.tocBytes = 100;
        cursor += 100;
      }
      if (flags & 0x8 && cursor + 4 <= buffer.length) {
        result.quality = buffer.readUInt32BE(cursor);
      }
      return result;
    }

    if (marker === 'VBRI') {
      const result = { kind: 'VBRI', isCbr: false };
      if (position + 18 <= buffer.length) {
        result.byteCount = buffer.readUInt32BE(position + 10);
        result.frameCount = buffer.readUInt32BE(position + 14);
      }
      return result;
    }
  }
  return undefined;
}

/**
 * Parse one MP3 file buffer.
 * @param {Buffer} buffer - the whole file.
 * @returns {object} structured media description
 */
export function parseMp3(buffer) {
  if (buffer.length < 4) throw new Error('file too small to be an MP3');

  const result = {
    container: 'MPEG audio (MP3)',
    tags: {},
    warnings: [],
  };

  let audioStart = 0;

  // ID3v2 tag at the head.
  if (buffer.toString('latin1', 0, 3) === 'ID3') {
    const id3 = parseId3v2(buffer);
    Object.assign(result.tags, id3.tags);
    result.id3v2Version = id3.version;
    result.id3v2SizeBytes = id3.size;
    audioStart = id3.size;
  }

  const found = findFirstFrame(buffer, audioStart);
  if (!found) {
    // A tag-only buffer is still identifiable, but there is no audio frame.
    result.note = 'no valid MPEG audio frame header found';
    if (Object.keys(result.tags).length > 0) result.hasTagsOnly = true;
    return result;
  }

  const { frame, offset, validated } = found;
  result.audioStart = offset;
  result.firstFrameValidated = validated;
  result.version = frame.version;
  result.layer = frame.layerName;
  result.bitrateKbps = frame.bitrateKbps;
  result.sampleRate = frame.sampleRate;
  result.channels = frame.channels;
  result.channelMode = frame.channelModeName;
  result.crcProtected = frame.crcProtected;

  const vbr = parseVbrHeader(buffer, offset, frame);
  const audioBytes = buffer.length - offset;

  if (vbr && vbr.frameCount) {
    const durationSeconds = (vbr.frameCount * frame.samplesPerFrame) / frame.sampleRate;
    // Reject an implausible frame count (a corrupt or misread header) and fall
    // back to the byte-derived estimate below.
    if (durationSeconds > 0 && durationSeconds < 86400 && vbr.frameCount * frame.frameLength <= audioBytes * 8) {
      result.vbr = true;
      result.vbrHeader = vbr.kind;
      result.frameCount = vbr.frameCount;
      result.durationSeconds = durationSeconds;
      const bytes = vbr.byteCount ?? audioBytes;
      if (durationSeconds > 0) result.averageBitrateKbps = Math.round((bytes * 8) / durationSeconds / 1000);
      result.warnings.push('duration derived from the VBR header');
      return finishMp3(result, buffer);
    }
    result.warnings.push('VBR header present but its frame count was implausible; duration estimated from the stream size');
  }

  // Without a usable VBR header, compute duration from the CBR frame length.
  {
    if (vbr) result.vbrHeader = vbr.kind;
    const frameCount = Math.floor(audioBytes / frame.frameLength);
    result.frameCount = frameCount;
    result.durationSeconds = (frameCount * frame.samplesPerFrame) / frame.sampleRate;
    result.averageBitrateKbps = frame.bitrateKbps;
    if (!vbr) result.vbr = false;
  }

  return finishMp3(result, buffer);
}

/**
 * Attach the ID3v1 trailer (only filling fields ID3v2 did not supply) and
 * return the finished record.
 * @param {object} result - the partially built MP3 description
 * @param {Buffer} buffer - the whole file
 * @returns {object} the completed description
 */
function finishMp3(result, buffer) {
  const id3v1 = parseId3v1(buffer);
  if (id3v1) {
    result.hasId3v1 = true;
    for (const [key, value] of Object.entries(id3v1.tags)) {
      if (result.tags[key] === undefined) result.tags[key] = value;
    }
    if (result.tags.genre === undefined && id3v1.genreIndex < ID3V1_GENRES.length) {
      result.tags.genre = ID3V1_GENRES[id3v1.genreIndex];
    }
  }

  return result;
}

/**
 * Validate a leading frame header — used to disambiguate stray extensions.
 *
 * A single parseable header is weak evidence, so this requires a confirmed
 * CHAIN of two frames that agree on version/layer/sample rate. Without that,
 * byte sequences inside an unrelated container (a 188-byte MPEG-TS packet, for
 * example) can be mistaken for MPEG audio.
 */
export function looksLikeMp3(buffer) {
  if (buffer.length >= 3 && buffer.toString('latin1', 0, 3) === 'ID3') return true;
  // Skip a possible ID3v2 tag before probing.
  let start = 0;
  if (buffer.length >= 10 && buffer.toString('latin1', 0, 3) === 'ID3') {
    start = 10 + readSyncSafe(buffer, 6);
  }
  return hasConfirmedFrameChain(buffer, Math.min(start, buffer.length));
}

/**
 * Search for two consecutive MPEG frames whose predicted lengths line up and
 * whose fixed parameters agree.
 * @param {Buffer} buffer
 * @param {number} start - offset to scan from
 * @returns {boolean}
 */
function hasConfirmedFrameChain(buffer, start) {
  const limit = Math.min(buffer.length - 4, start + 65536);
  for (let offset = start; offset <= limit; offset += 1) {
    const first = parseFrameHeader(buffer, offset);
    if (!first) continue;
    const second = parseFrameHeader(buffer, offset + first.frameLength);
    if (!second) continue;
    if (second.version === first.version
      && second.layer === first.layer
      && second.sampleRate === first.sampleRate) {
      return true;
    }
  }
  return false;
}

/** Adjectival bitrate quality label for reporting. */
export function bitrateLabel(kbps) {
  if (!Number.isFinite(kbps)) return 'unknown';
  if (kbps >= 256) return 'high';
  if (kbps >= 160) return 'standard';
  if (kbps >= 96) return 'low';
  return 'very low';
}
