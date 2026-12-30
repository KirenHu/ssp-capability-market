/**
 * Matroska / WebM parser (EBML).
 *
 * EBML is a binary tree of elements, each identified by a variable-length ID
 * and described by a variable-length size. Everything that makes this format
 * hard lives in those two varints:
 *
 *  - An element ID keeps its leading length-marker bit (the ID for Segment is
 *    the 4 bytes 0x18538067, not 0x538067), whereas a size value strips it.
 *  - A size whose marker is in the top bit position and whose value bits are
 *    all 1s means "unknown size" (used by live-streamed Segment/Cluster), and
 *    parsing must continue to the parent's end rather than skip a length.
 *
 * Duration in Matroska is stored in TimestampScale units (default 1,000,000 ns
 * = 1 ms), so a raw Duration must be multiplied by TimestampScale to get
 * nanoseconds. Treating the raw value as milliseconds is the classic bug.
 *
 * Pure Node: reads only, never writes.
 */

/** Element IDs this parser acts on (values include the length-marker bits). */
const ID = {
  EBML: 0x1a45dfa3,
  DocType: 0x4282,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Duration: 0x4489,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,
  Title: 0x7ba9,
  DateUTC: 0x4461,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecName: 0x258688,
  CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  DisplayWidth: 0x54b0,
  DisplayHeight: 0x54ba,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  OutputSamplingFrequency: 0x78b5,
  Channels: 0x9f,
  BitDepth: 0x6264,
  Tags: 0x1254c367,
  Tag: 0x7373,
  SimpleTag: 0x67c8,
  TagName: 0x45a3,
  TagString: 0x4487,
  TagLanguage: 0x447a,
  SeekHead: 0x114d9b74,
  Cluster: 0x1f43b675,
  Attachments: 0x1941a469,
  Chapters: 0x1043a770,
};

/** Reverse lookup so element IDs can be reported by name. */
const ID_NAMES = new Map(Object.entries(ID).map(([name, id]) => [id, name]));

/** Matroska track types. */
const TRACK_TYPES = { 1: 'video', 2: 'audio', 3: 'complex', 16: 'logo', 17: 'subtitle', 18: 'buttons', 32: 'control', 33: 'metadata' };

/** Well-known CodecIDs mapped to a friendlier codec name. */
const CODEC_NAMES = {
  V_VP8: 'VP8',
  V_VP9: 'VP9',
  V_AV1: 'AV1',
  'V_MPEG4/ISO/AVC': 'H.264/AVC',
  V_MPEG4_ISO_AVC: 'H.264/AVC',
  'V_MPEGH/ISO/HEVC': 'H.265/HEVC',
  V_MPEGH_ISO_HEVC: 'H.265/HEVC',
  V_MPEG2: 'MPEG-2 Video',
  V_MPEG1: 'MPEG-1 Video',
  V_MPEG4: 'MPEG-4 Visual',
  V_MS_VFW: 'VFW (Video for Windows)',
  V_THEORA: 'Theora',
  V_PRORES: 'ProRes',
  A_OPUS: 'Opus',
  A_VORBIS: 'Vorbis',
  A_AAC: 'AAC',
  'A_AAC/MPEG4/LC': 'AAC LC',
  'A_AAC/MPEG4/LC/SBR': 'HE-AAC (SBR)',
  'A_AAC/MPEG2/LC': 'AAC LC (MPEG-2)',
  A_MPEG_L1: 'MPEG-1 Layer I',
  A_MPEG_L2: 'MPEG-1 Layer II',
  A_MPEG_L3: 'MP3',
  A_AC3: 'AC-3',
  A_EAC3: 'E-AC-3',
  A_DTS: 'DTS',
  A_FLAC: 'FLAC',
  A_PCM_INT_LE: 'PCM (int LE)',
  A_PCM_INT_BE: 'PCM (int BE)',
  A_PCM_FLOAT_LE: 'PCM (float LE)',
  A_TRUEHD: 'TrueHD',
  A_MLP: 'MLP',
  A_ALAC: 'ALAC',
  A_MS_ACM: 'ACM (Audio Compression Manager)',
  S_TEXT_UTF8: 'UTF-8 subtitles',
  S_TEXT_ASS: 'ASS/SSA subtitles',
  S_TEXT_WEBVTT: 'WebVTT subtitles',
  S_HDMV_PGS_SUBTITLE: 'PGS subtitles',
  S_VOBSUB: 'VobSub subtitles',
  S_TEXT_USF: 'USF subtitles',
  S_KATE: 'Kate subtitles',
};

/**
 * Read an EBML variable-length integer.
 * @param {Buffer} buffer
 * @param {number} offset
 * @param {boolean} keepMarker - true for element IDs (marker kept), false for sizes
 * @returns {{value: number, length: number, unknown?: boolean} | undefined}
 */
function readVint(buffer, offset, keepMarker) {
  if (offset >= buffer.length) return undefined;
  const first = buffer[offset];
  if (first === 0) return undefined; // a length descriptor cannot start with 0

  // Find the marker bit: the number of leading zeros gives the byte length - 1.
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buffer.length) return undefined;

  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = buffer[offset + i];
    // Multiply instead of shifting: IDs can be 4+ bytes and would overflow
    // JS's signed 32-bit bitwise operators.
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }

  // An unknown-size element has every value bit set to 1.
  return { value, length, unknown: !keepMarker && allOnes };
}

/** Read a big-endian unsigned integer of `length` bytes (1-8). */
function readUInt(buffer, offset, length) {
  if (length < 1 || length > 8 || offset + length > buffer.length) return undefined;
  let value = 0;
  for (let i = 0; i < length; i += 1) value = value * 256 + buffer[offset + i];
  return value;
}

/** Read a big-endian signed integer of `length` bytes. */
function readInt(buffer, offset, length) {
  const unsigned = readUInt(buffer, offset, length);
  if (unsigned === undefined) return undefined;
  const bits = length * 8;
  const limit = 2 ** bits;
  return unsigned >= limit / 2 ? unsigned - limit : unsigned;
}

/** Read a big-endian IEEE float of 4 or 8 bytes. */
function readFloat(buffer, offset, length) {
  if (offset + length > buffer.length) return undefined;
  return length === 4 ? buffer.readFloatBE(offset) : buffer.readDoubleBE(offset);
}

/** ISO 8601 date rendering for Matroska DateUTC (nanoseconds since 2001-01-01). */
function formatEbmlDate(nanoseconds) {
  // 2001-01-01T00:00:00 UTC in ms.
  const EPOCH_2001_MS = 978307200000;
  const ms = EPOCH_2001_MS + Number(nanoseconds) / 1e6;
  if (!Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

/**
 * Walk a range of sibling elements, invoking `visit` for each.
 * Handles unknown-size elements by treating the parent's end as their end.
 */
function walkElements(buffer, start, end, visit, depth = 0) {
  let offset = start;
  let guard = 0;

  while (offset < end && offset < buffer.length) {
    if (guard++ > 100000) return;

    const id = readVint(buffer, offset, true);
    if (!id) return;

    const size = readVint(buffer, offset + id.length, false);
    if (!size) return;

    const headerSize = id.length + size.length;
    const dataStart = offset + headerSize;

    // An unknown-size element runs to the end of its parent.
    const dataEnd = size.unknown ? end : Math.min(dataStart + size.value, end);

    visit(id.value, dataStart, dataEnd, depth);

    if (dataEnd <= offset) return; // no forward progress — stop rather than spin
    offset = dataEnd;
  }
}

/** Read a UTF-8 string element body. */
function readString(buffer, start, end) {
  if (end <= start) return '';
  return buffer.toString('utf8', start, Math.min(end, buffer.length)).replace(/\0+$/g, '');
}

/**
 * Parse the EBML header (DocType etc.).
 */
function parseEbmlHeader(buffer, start, end) {
  const header = {};
  walkElements(buffer, start, end, (id, dataStart, dataEnd) => {
    if (id === ID.DocType) header.docType = readString(buffer, dataStart, dataEnd);
  });
  return header;
}

/**
 * Parse the Segment > Info element for timing and title.
 */
function parseInfo(buffer, start, end, result) {
  let timestampScale = 1000000; // Matroska default: 1 ms in nanoseconds.
  let rawDuration;
  const info = {};

  walkElements(buffer, start, end, (id, dataStart, dataEnd) => {
    const length = dataEnd - dataStart;
    if (id === ID.TimestampScale) {
      const scale = readUInt(buffer, dataStart, length);
      if (scale && scale > 0) timestampScale = scale;
    } else if (id === ID.Duration) {
      rawDuration = readFloat(buffer, dataStart, length);
    } else if (id === ID.Title) {
      result.tags.title = readString(buffer, dataStart, dataEnd);
    } else if (id === ID.MuxingApp) {
      info.muxingApp = readString(buffer, dataStart, dataEnd);
    } else if (id === ID.WritingApp) {
      info.writingApp = readString(buffer, dataStart, dataEnd);
    } else if (id === ID.DateUTC) {
      const ns = readUInt(buffer, dataStart, length);
      if (ns !== undefined) info.dateUtc = formatEbmlDate(ns);
    }
  });

  result.timestampScaleNs = timestampScale;
  if (info.muxingApp) result.muxingApp = info.muxingApp;
  if (info.writingApp) {
    result.writingApp = info.writingApp;
    if (!result.tags.encoder) result.tags.encoder = info.writingApp;
  }
  if (info.dateUtc) result.createdIso = info.dateUtc;

  // Duration is expressed in TimestampScale units, NOT milliseconds directly.
  if (rawDuration !== undefined && Number.isFinite(rawDuration)) {
    result.rawDuration = rawDuration;
    result.durationSeconds = (rawDuration * timestampScale) / 1e9;
    if (result.durationSeconds < 0) result.durationSeconds = undefined;
  }
}

/**
 * Parse the Tracks element into per-track descriptions.
 */
function parseTracks(buffer, start, end, result) {
  const tracks = [];

  walkElements(buffer, start, end, (id, dataStart, dataEnd) => {
    if (id !== ID.TrackEntry) return;

    const track = { number: undefined, type: undefined, codec: undefined };
    walkElements(buffer, dataStart, dataEnd, (childId, childStart, childEnd) => {
      const length = childEnd - childStart;
      switch (childId) {
        case ID.TrackNumber:
          track.number = readUInt(buffer, childStart, length);
          break;
        case ID.TrackType:
          track.typeCode = readUInt(buffer, childStart, length);
          track.type = TRACK_TYPES[track.typeCode] ?? `type ${track.typeCode}`;
          break;
        case ID.CodecID: {
          const raw = readString(buffer, childStart, childEnd);
          track.codecId = raw;
          track.codec = CODEC_NAMES[raw] ?? raw;
          break;
        }
        case ID.CodecName:
          track.codecName = readString(buffer, childStart, childEnd);
          break;
        case ID.DefaultDuration: {
          // Nanoseconds per frame — the inverse of the frame rate.
          const ns = readUInt(buffer, childStart, length);
          if (ns && ns > 0) track.frameRate = 1e9 / ns;
          break;
        }
        case ID.Video:
          walkElements(buffer, childStart, childEnd, (videoId, videoStart, videoEnd) => {
            const videoLength = videoEnd - videoStart;
            if (videoId === ID.PixelWidth) track.width = readUInt(buffer, videoStart, videoLength);
            else if (videoId === ID.PixelHeight) track.height = readUInt(buffer, videoStart, videoLength);
            else if (videoId === ID.DisplayWidth) track.displayWidth = readUInt(buffer, videoStart, videoLength);
            else if (videoId === ID.DisplayHeight) track.displayHeight = readUInt(buffer, videoStart, videoLength);
          });
          break;
        case ID.Audio: {
          // Audio settings are EBML floats: SamplingFrequency, Channels, BitDepth.
          walkElements(buffer, childStart, childEnd, (audioId, audioStart, audioEnd) => {
            const audioLength = audioEnd - audioStart;
            if (audioId === ID.SamplingFrequency) {
              const hz = readFloat(buffer, audioStart, audioLength);
              if (hz && hz > 0) track.sampleRate = Math.round(hz);
            } else if (audioId === ID.OutputSamplingFrequency) {
              const hz = readFloat(buffer, audioStart, audioLength);
              if (hz && hz > 0) track.outputSampleRate = Math.round(hz);
            } else if (audioId === ID.Channels) {
              track.channels = readUInt(buffer, audioStart, audioLength);
            } else if (audioId === ID.BitDepth) {
              track.bitDepth = readUInt(buffer, audioStart, audioLength);
            }
          });
          break;
        }
        default:
          break;
      }
    });

    if (track.codecId || track.number !== undefined) tracks.push(track);
  });

  if (tracks.length > 0) result.tracks = tracks;
}

/** Parse the Tags element (SimpleTag name/value pairs). */
function parseTags(buffer, start, end, result) {
  const tags = result.tags;

  const readSimpleTags = (tagStart, tagEnd, prefix) => {
    let name;
    let value;
    walkElements(buffer, tagStart, tagEnd, (id, dataStart, dataEnd, depth) => {
      if (id === ID.TagName) name = readString(buffer, dataStart, dataEnd);
      else if (id === ID.TagString) value = readString(buffer, dataStart, dataEnd);
      else if (id === ID.SimpleTag) readSimpleTags(dataStart, dataEnd, prefix);
    });

    if (!name || !value) return;
    // Uppercase Matroska tag names map onto the friendly names used elsewhere.
    const key = name.toLowerCase();
    const mapped =
      key === 'title' ? 'title'
        : key === 'artist' ? 'artist'
          : key === 'album' ? 'album'
            : key === 'date_released' ? 'year'
              : key === 'track_number' ? 'trackNumber'
                : key === 'encoder' ? 'encoder'
                  : `tag:${name}`;
    if (tags[mapped] === undefined) tags[mapped] = value;
  };

  walkElements(buffer, start, end, (id, dataStart, dataEnd) => {
    if (id === ID.Tag) readSimpleTags(dataStart, dataEnd, '');
  });
}

/**
 * Parse a Matroska/WebM file.
 * @param {Buffer} buffer - the file head
 * @returns {object} structured description
 */
export function parseMatroska(buffer) {
  if (buffer.length < 4) throw new Error('file too small to be Matroska');
  if (buffer.readUInt32BE(0) !== ID.EBML) throw new Error('missing EBML header signature');

  const result = { container: 'Matroska/EBML', tags: {}, warnings: [], elements: [] };

  const ebmlHeader = readVint(buffer, 0, true);
  const ebmlSize = ebmlHeader ? readVint(buffer, ebmlHeader.length, false) : undefined;
  if (ebmlHeader && ebmlSize && !ebmlSize.unknown) {
    const headerEnd = ebmlHeader.length + ebmlSize.length + ebmlSize.value;
    const parsed = parseEbmlHeader(buffer, ebmlHeader.length + ebmlSize.length, headerEnd);
    if (parsed.docType) {
      result.docType = parsed.docType;
      result.container = parsed.docType === 'webm' ? 'WebM (EBML)' : `Matroska (${parsed.docType})`;
    }
  }

  // Everything after the EBML header is the Segment.
  let foundSegment = false;

  walkElements(buffer, 0, buffer.length, (id, dataStart, dataEnd, depth) => {
    if (depth !== 0) return;
    result.elements.push(ID_NAMES.get(id) ?? `0x${id.toString(16)}`);
    if (id !== ID.Segment) return;

    foundSegment = true;
    walkElements(buffer, dataStart, dataEnd, (childId, childStart, childEnd) => {
      if (childId === ID.Info) parseInfo(buffer, childStart, childEnd, result);
      else if (childId === ID.Tracks) parseTracks(buffer, childStart, childEnd, result);
      else if (childId === ID.Tags) parseTags(buffer, childStart, childEnd, result);
      else if (childId === ID.Cluster && !result.sawCluster) {
        result.sawCluster = true;
        result.sawClusterDepth = 0;
      }
    });
  });

  if (!foundSegment) result.warnings.push('no Segment element found');

  const tracks = result.tracks ?? [];
  const video = tracks.find((t) => t.type === 'video');
  const audio = tracks.find((t) => t.type === 'audio');

  if (video) {
    result.video = {
      codec: video.codec,
      width: video.displayWidth ?? video.width,
      height: video.displayHeight ?? video.height,
      frameRate: video.frameRate,
    };
  }
  if (audio) {
    result.audio = {
      codec: audio.codec,
      channels: audio.channels,
      sampleRate: audio.outputSampleRate ?? audio.sampleRate,
      bitDepth: audio.bitDepth,
    };
  }

  // CodecPrivate presence is worth noting for AAC/ALAC where it carries config.
  const codecPrivateTracks = tracks.filter((t) => t.codecId === 'A_AAC').map((t) => t.number);
  if (codecPrivateTracks.length > 0) {
    result.warnings.push('AAC tracks store their AudioSpecificConfig in CodecPrivate, which this parser reports presence of but does not decode');
  }

  if (!result.durationSeconds && !result.sawCluster) {
    result.warnings.push('no Duration or Cluster found in the bytes read; the file may be truncated or streamed');
  }

  return result;
}

/** True when the leading bytes are an EBML/Matroska header. */
export function looksLikeMatroska(buffer) {
  return buffer.length >= 4 && buffer.readUInt32BE(0) === ID.EBML;
}
