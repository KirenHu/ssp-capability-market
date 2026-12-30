/**
 * RIFF container parser: WAV (audio), AVI (video), and WebP/ANI detection.
 *
 * RIFF is a little-endian chunked container: "RIFF" + uint32 size + form type,
 * then a sequence of "FOURCC + uint32 size + payload" chunks. Every chunk with
 * an odd payload length is followed by one pad byte that is NOT counted in the
 * chunk size — forgetting that pad is the classic RIFF parsing bug.
 *
 * Pure Node: reads only, never writes.
 */

/** Read a FOURCC at `offset` as latin1 text. */
function fourcc(buffer, offset) {
  return offset + 4 <= buffer.length ? buffer.toString('latin1', offset, offset + 4) : '';
}

/** Format a WAVE format tag number as a codec name. */
const WAVE_FORMATS = {
  0x0001: 'PCM',
  0x0002: 'Microsoft ADPCM',
  0x0003: 'IEEE float',
  0x0006: 'A-law',
  0x0007: 'mu-law',
  0x0011: 'IMA ADPCM',
  0x0031: 'GSM 6.10',
  0x0050: 'MPEG',
  0x0055: 'MP3 (MPEG Layer III)',
  0x00ff: 'AAC',
  0x0161: 'WMA v2',
  0x0162: 'WMA Pro',
  0x0163: 'WMA Lossless',
  0x2000: 'AC-3',
  0xfffe: 'extensible',
};

/** Map a channel count to a readable name when it is a known layout. */
function channelName(count) {
  if (count === 1) return 'mono';
  if (count === 2) return 'stereo';
  return undefined;
}

/**
 * Parse the WAVE `fmt ` chunk payload.
 * Handles the WAVE_FORMAT_EXTENSIBLE (0xFFFE) case, where the real format tag
 * lives in the first 2 bytes of the SubFormat GUID.
 * @param {Buffer} buffer - chunk payload
 */
function parseWaveFmt(buffer) {
  if (buffer.length < 16) throw new Error('WAVE fmt chunk is shorter than 16 bytes');

  let formatTag = buffer.readUInt16LE(0);
  const channels = buffer.readUInt16LE(2);
  const sampleRate = buffer.readUInt32LE(4);
  const byteRate = buffer.readUInt32LE(8);
  const blockAlign = buffer.readUInt16LE(12);
  const bitsPerSample = buffer.readUInt16LE(14);

  let validBitsPerSample;
  let channelMask;
  let subFormatGuid;

  if (formatTag === 0xfffe && buffer.length >= 40) {
    // WAVEFORMATEXTENSIBLE: cbSize(2) validBits(2) channelMask(4) GUID(16)
    validBitsPerSample = buffer.readUInt16LE(18);
    channelMask = buffer.readUInt32LE(20);
    subFormatGuid = buffer.toString('hex', 24, 40);
    // The GUID's first 2 bytes (little-endian) repeat the real format tag.
    formatTag = buffer.readUInt16LE(24);
  }

  const isFloat = formatTag === 0x0003;

  return {
    formatTag,
    codec: WAVE_FORMATS[formatTag] ?? `unknown format tag 0x${formatTag.toString(16)}`,
    channels,
    channelLayout: channelName(channels),
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    validBitsPerSample,
    channelMask,
    subFormatGuid,
    bitrateKbps: byteRate > 0 ? Math.round((byteRate * 8) / 1000) : undefined,
    float: isFloat,
  };
}

/** Cap the reported chunk list so a pathological file cannot flood the report. */
const MAX_LISTED_CHUNKS = 24;

/**
 * Walk the chunk list of a RIFF file.
 * @param {Buffer} buffer - the file head
 * @param {number} start - offset of the first chunk
 * @returns {{ chunks: Array<{id: string, size: number, offset: number, dataOffset: number}>, truncated: boolean }}
 */
function walkChunks(buffer, start) {
  const chunks = [];
  let offset = start;
  let truncated = false;

  while (offset + 8 <= buffer.length) {
    const id = fourcc(buffer, offset);
    if (!/^[\x20-\x7e]{4}$/.test(id)) break;

    const size = buffer.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;

    if (chunks.length >= MAX_LISTED_CHUNKS) {
      truncated = true;
      break;
    }

    chunks.push({ id, size, offset, dataOffset });

    // Advance by the declared size plus the odd-length pad byte. A size that
    // would overflow the read window means the payload continues past our
    // slice, so stop here rather than misparse the tail.
    const advance = size + (size % 2);
    if (dataOffset + size > buffer.length) {
      truncated = true;
      break;
    }
    if (advance <= 0) break;
    offset = dataOffset + advance;
  }

  return { chunks, truncated };
}

/**
 * Parse a WAV file.
 * @param {Buffer} buffer - the file head
 * @returns {object} structured description
 */
function parseWave(buffer) {
  const result = { container: 'RIFF/WAVE', tags: {}, warnings: [] };

  const { chunks } = walkChunks(buffer, 12);
  result.chunks = chunks.map((c) => `${c.id}(${c.size})`);

  const fmt = chunks.find((c) => c.id === 'fmt ');
  if (fmt) {
    try {
      Object.assign(result, parseWaveFmt(buffer.subarray(fmt.dataOffset, fmt.dataOffset + fmt.size)));
    } catch (error) {
      result.warnings.push(`could not parse fmt chunk: ${error.message}`);
    }
  } else {
    result.warnings.push('no fmt chunk found');
  }

  const data = chunks.find((c) => c.id === 'data');
  if (data) {
    result.dataBytes = data.size;
    // Duration = data bytes / byte rate. For compressed WAV the byte rate is
    // still the stream's average, so this stays a good estimate.
    if (result.byteRate > 0) {
      result.durationSeconds = data.size / result.byteRate;
    }
  }

  // A WAV inside a RIFF can carry a LIST/INFO metadata block.
  const list = chunks.find((c) => c.id === 'LIST');
  if (list && fourcc(buffer, list.dataOffset) === 'INFO') {
    result.tags = parseRiffInfo(buffer, list.dataOffset + 4, list.dataOffset + list.size);
  }

  if (result.durationSeconds === undefined && result.dataBytes === undefined) {
    result.warnings.push('no data chunk found; duration unavailable');
  }

  return result;
}

/** Parse a RIFF LIST/INFO block into friendly tags. */
function parseRiffInfo(buffer, start, end) {
  const INFO_NAMES = {
    INAM: 'title', IART: 'artist', IPRD: 'album', ICRD: 'date', IGNR: 'genre',
    ICMT: 'comment', ISFT: 'encoder', ITCH: 'technician', ICOP: 'copyright',
    ISRC: 'source', IENG: 'engineer', IKEY: 'keywords', IMED: 'medium',
    'ICMS': 'commissioned', 'IARL': 'archivalLocation',
  };
  const tags = {};
  let offset = start;

  while (offset + 8 <= end) {
    const id = fourcc(buffer, offset);
    if (!/^[\x20-\x7e]{4}$/.test(id)) break;
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > end) break;

    const name = INFO_NAMES[id] ?? id.toLowerCase();
    const value = buffer.toString('latin1', dataStart, dataEnd).replace(/\0+$/g, '').trim();
    if (value) tags[name] = value;

    offset = dataEnd + (size % 2);
  }

  return tags;
}

/**
 * Parse an AVI file's stream headers.
 *
 * AVI nests its important data inside `LIST hdrl` -> `LIST strl` -> `strh`/`strf`,
 * so a flat top-level chunk walk finds only one opaque LIST. This parser walks
 * the container recursively instead, which is also why it does not reuse
 * walkChunks for the stream discovery.
 * @param {Buffer} buffer - the file head
 * @returns {object} structured description
 */
function parseAvi(buffer) {
  const result = { container: 'RIFF/AVI', tags: {}, warnings: [] };

  // Recursively locate every chunk id inside nested LIST structures.
  const found = [];
  collectChunks(buffer, 12, buffer.length, found);

  // Report the meaningful structure rather than just the top-level LIST.
  result.chunks = found.map((c) => `${c.id}(${c.size})`).slice(0, MAX_LISTED_CHUNKS);

  const avih = found.find((c) => c.id === 'avih');
  if (avih && avih.dataOffset + 40 <= buffer.length) {
    const o = avih.dataOffset;
    const microsecondsPerFrame = buffer.readUInt32LE(o);
    const totalFrames = buffer.readUInt32LE(o + 16);
    result.totalFrames = totalFrames;
    result.width = buffer.readUInt32LE(o + 32);
    result.height = buffer.readUInt32LE(o + 36);
    if (microsecondsPerFrame > 0) {
      result.frameRate = 1000000 / microsecondsPerFrame;
      // Guard against the placeholder totalFrames value (0xFFFFFFFF).
      if (totalFrames > 0 && totalFrames < 0xffffffff) {
        result.durationSeconds = (totalFrames * microsecondsPerFrame) / 1000000;
      }
    }
  }

  // Rebuild the stream list from the nested `strl` lists. For a LIST entry,
  // `dataOffset` already points past the 4-byte list type, so the children run
  // from dataOffset to dataOffset + size.
  const streams = [];
  for (const strl of found.filter((c) => c.id === 'strl' && c.isList)) {
    const stream = parseAviStream(buffer, strl.dataOffset, strl.dataOffset + strl.size);
    if (stream && Object.keys(stream).length > 0) streams.push(stream);
  }
  if (streams.length > 0) result.streams = streams;

  const videoStream = streams.find((s) => s.type === 'vids');
  const audioStream = streams.find((s) => s.type === 'auds');

  if (videoStream) {
    result.video = {
      codec: videoStream.handler,
      width: videoStream.width ?? result.width,
      height: videoStream.height ?? result.height,
      frameRate: videoStream.rate,
      bitrateKbps: videoStream.bitrateKbps,
    };
  }
  if (audioStream) {
    result.audio = {
      codec: audioStream.handler && audioStream.handler !== '\0\0\0\0'
        ? audioStream.handler
        : audioStream.codec,
      channels: audioStream.channels,
      sampleRate: audioStream.sampleRate,
      bitrateKbps: audioStream.bitrateKbps,
      bitsPerSample: audioStream.bitsPerSample,
    };
  }

  return result;
}

/** Cap recursion so a malformed file cannot cause unbounded work. */
const MAX_RIFF_DEPTH = 8;

/**
 * Recursively collect chunks, descending into LIST structures.
 * A `LIST` payload begins with a 4-byte list type, then child chunks.
 * @param {Buffer} buffer
 * @param {number} start - offset of the first chunk
 * @param {number} end - end of the enclosing structure
 * @param {Array} out - accumulator
 * @param {number} depth - current recursion depth
 */
function collectChunks(buffer, start, end, out, depth = 0) {
  if (depth > MAX_RIFF_DEPTH) return;

  let offset = start;
  while (offset + 8 <= end && offset + 8 <= buffer.length) {
    const id = fourcc(buffer, offset);
    if (!/^[\x20-\x7e]{4}$/.test(id)) break;

    const size = buffer.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;
    const dataEnd = dataOffset + size;
    if (dataEnd > buffer.length || dataEnd > end) break;

    if (id === 'LIST' || id === 'RIFF') {
      const listType = fourcc(buffer, dataOffset);
      out.push({ id: listType, size: size - 4, dataOffset: dataOffset + 4, offset, isList: true, listOf: id });
      collectChunks(buffer, dataOffset + 4, dataEnd, out, depth + 1);
    } else {
      out.push({ id, size, dataOffset, offset, isList: false });
    }

    const advance = size + (size % 2);
    if (advance <= 0) break;
    offset = dataOffset + advance;
  }
}

/** Parse one AVI `strl` list (its `strh` and optional `strf`). */
function parseAviStream(buffer, start, end) {
  const stream = {};
  let offset = start;

  while (offset + 8 <= end && offset + 8 <= buffer.length) {
    const id = fourcc(buffer, offset);
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (dataStart + size > buffer.length) break;

    if (id === 'strh' && size >= 48) {
      stream.type = fourcc(buffer, dataStart);
      stream.handler = fourcc(buffer, dataStart + 4);
      const scale = buffer.readUInt32LE(dataStart + 20);
      const rate = buffer.readUInt32LE(dataStart + 24);
      if (scale > 0 && rate > 0) stream.rate = rate / scale;
      stream.length = buffer.readUInt32LE(dataStart + 32);
      stream.suggestedBufferSize = buffer.readUInt32LE(dataStart + 40);
      const quality = buffer.readUInt32LE(dataStart + 44);
      if (quality > 0 && quality !== 0xffffffff) stream.quality = quality;
    } else if (id === 'strf' && size >= 16) {
      if (stream.type === 'vids') {
        stream.width = buffer.readUInt32LE(dataStart + 4);
        stream.height = buffer.readUInt32LE(dataStart + 8);
      } else if (stream.type === 'auds') {
        const fmt = parseWaveFmt(buffer.subarray(dataStart, dataStart + size));
        stream.channels = fmt.channels;
        stream.sampleRate = fmt.sampleRate;
        stream.bitsPerSample = fmt.bitsPerSample;
        stream.codec = fmt.codec;
        stream.bitrateKbps = fmt.bitrateKbps;
      }
    }

    offset = dataStart + size + (size % 2);
  }

  return Object.keys(stream).length > 0 ? stream : undefined;
}

/**
 * Parse a RIFF file (WAV, AVI, WebP, or other RIFF form).
 * @param {Buffer} buffer - the file head
 * @returns {object} structured description
 */
export function parseRiff(buffer) {
  if (buffer.length < 12) throw new Error('file too small to be a RIFF container');
  const rawForm = fourcc(buffer, 8);
  const form = rawForm.trim().toLowerCase();

  if (form === 'wave') return parseWave(buffer);
  if (form === 'avi') return parseAvi(buffer);

  // Other RIFF forms (WebP, ANI, CDDA...) are identifiable but not media we
  // fully describe — report the form so the caller can say what it truly is.
  const { chunks, truncated } = walkChunks(buffer, 12);
  return {
    container: `RIFF/${form}`,
    riffForm: rawForm,
    chunks: chunks.map((c) => `${c.id}(${c.size})`),
    chunksTruncated: truncated,
    tags: {},
    warnings: [`RIFF form "${form}" is not WAV or AVI; only the chunk list is reported`],
  };
}

/**
 * Report the RIFF form from the leading bytes, for format sniffing.
 * @param {Buffer} buffer
 * @returns {string|undefined} 'wav', 'avi', or another lowercase form name
 */
export function riffForm(buffer) {
  if (buffer.length < 12) return undefined;
  if (buffer.toString('latin1', 0, 4) !== 'RIFF') return undefined;
  // Trailing spaces are significant in FOURCCs ("AVI " is 4 chars), so the raw
  // form is returned alongside a trimmed name for comparison convenience.
  return fourcc(buffer, 8);
}

/**
 * The RIFF form name with trailing padding removed, lowercased.
 * Use this for comparisons; `riffForm` preserves the raw FOURCC.
 * @param {Buffer} buffer
 * @returns {string|undefined}
 */
export function riffFormName(buffer) {
  const raw = riffForm(buffer);
  return raw === undefined ? undefined : raw.trim().toLowerCase();
}
