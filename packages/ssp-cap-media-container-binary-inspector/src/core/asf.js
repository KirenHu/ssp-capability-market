/**
 * ASF (Advanced Systems Format) parser — the container behind .wmv, .wma,
 * and .asf files.
 *
 * ASF is a GUID-addressed object tree. Every object starts with a 16-byte GUID
 * followed by a 64-bit little-endian size that INCLUDES the 24-byte header.
 * This is worth stating because the natural (wrong) assumption is that the size
 * counts only the payload, which shifts every subsequent object.
 *
 * The header object holds a File Properties object (duration in 100-ns units)
 * and a Stream Properties object per stream.
 *
 * Pure Node: reads only, never writes.
 */

/** ASF GUIDs, stored as the little-endian byte strings that appear on disk. */
const GUID = {
  // Header Object: 75B22630-668E-11CF-A6D9-00AA0062CE6C
  header: '3026b2758e66cf11a6d900aa0062ce6c',
  // File Properties Object: 8CABDCA1-A947-11CF-8EE4-00C00C205365
  fileProperties: 'a1dcab8c47a9cf118ee400c00c205365',
  // Stream Properties Object: B7DC0791-A9B7-11CF-8EE6-00C00C205365
  streamProperties: '9107dcb7b7a9cf118ee600c00c205365',
  // Extended Stream Properties: 14E6A5CB-C672-4332-8399-A96952065B5A
  extendedStreamProperties: 'cba5e61472c632438399a96952065b5a',
  // Content Description Object: 75B22633-668E-11CF-A6D9-00AA0062CE6C
  contentDescription: '3326b2758e66cf11a6d900aa0062ce6c',
  // Extended Content Description: D2D0A440-E307-11D2-97F0-00A0C95EA850
  extendedContentDescription: '40a4d0d207e3d21197f000a0c95ea850',
  // Audio Media: F8699E40-5B4D-11CF-A8FD-00805F5C442B
  audioMedia: '409e69f84d5bcf11a8fd00805f5c442b',
  // Video Media: BC19EFC0-5B4D-11CF-A8FD-00805F5C442B
  videoMedia: 'c0ef19bc4d5bcf11a8fd00805f5c442b',
  // Data Object: 75B22636-668E-11CF-A6D9-00AA0062CE6C
  data: '3626b2758e66cf11a6d900aa0062ce6c',
};

/** Map a GUID byte string back to a readable name. */
const GUID_NAMES = new Map(Object.entries(GUID).map(([name, value]) => [value, name]));

/** ASF stream type GUIDs. */
const STREAM_TYPES = {
  [GUID.audioMedia]: 'audio',
  [GUID.videoMedia]: 'video',
};

/**
 * Parse an ASF file.
 * @param {Buffer} buffer - the file head
 * @param {number} fileSize - total file size
 * @returns {object} structured description
 */
export function parseAsf(buffer, fileSize) {
  if (buffer.length < 30) throw new Error('file too small to be an ASF container');
  const magic = buffer.toString('hex', 0, 16);
  if (magic !== GUID.header) throw new Error('missing ASF Header Object GUID');

  const result = { container: 'ASF', tags: {}, warnings: [], objects: [] };

  // The size field of the header object includes its own 24-byte header.
  const headerSize = readUInt64LE(buffer, 16);
  const headerEnd = Math.min(headerSize || buffer.length, buffer.length);

  const objectCount = buffer.readUInt32LE(24);
  result.objectCount = objectCount;

  // Walk the top-level objects inside the header.
  let offset = 30;
  while (offset + 24 <= headerEnd) {
    const guid = buffer.toString('hex', offset, offset + 16);
    const size = readUInt64LE(buffer, offset + 16);
    if (!size || size < 24) break;

    const name = GUID_NAMES.get(guid) ?? guid;
    result.objects.push(`${name}(${size})`);

    if (guid === GUID.fileProperties) {
      parseFileProperties(buffer, offset, result, fileSize);
    } else if (guid === GUID.streamProperties) {
      parseStreamProperties(buffer, offset, result);
    } else if (guid === GUID.contentDescription) {
      parseContentDescription(buffer, offset, result);
    } else if (guid === GUID.extendedContentDescription) {
      parseExtendedContentDescription(buffer, offset, result);
    }

    offset += size;
    if (offset <= 30) break;
  }

  if (!result.durationSeconds && !result.warnings.some((w) => /duration/i.test(w))) {
    result.warnings.push('no File Properties duration found in the bytes read');
  }

  if (result.streamKinds?.length) {
    if (result.streamKinds.includes('video') && !result.video) result.video = { codec: 'unknown video' };
    if (result.streamKinds.includes('audio') && !result.audio) result.audio = { codec: 'unknown audio' };
  }

  return result;
}

/** Read a 64-bit little-endian unsigned integer as a Number (exact below 2^53). */
function readUInt64LE(buffer, offset) {
  if (offset + 8 > buffer.length) return 0;
  const low = buffer.readUInt32LE(offset);
  const high = buffer.readUInt32LE(offset + 4);
  return high * 4294967296 + low;
}

/**
 * Parse a File Properties object.
 * Layout after the 24-byte object header: fileId(16) fileSize(8) creation(8)
 * packets(8) playDuration(8, 100-ns units) sendDuration(8) preroll(8, ms) flags(4)
 */
function parseFileProperties(buffer, offset, result, fileSize) {
  const base = offset + 24;
  if (base + 80 > buffer.length) {
    result.warnings.push('File Properties object extends past the bytes read');
    return;
  }

  const declaredFileSize = readUInt64LE(buffer, base + 16);
  const creationDate = readUInt64LE(buffer, base + 24);
  const packetCount = readUInt64LE(buffer, base + 32);
  const playDuration = readUInt64LE(buffer, base + 40);
  const sendDuration = readUInt64LE(buffer, base + 48);
  const preroll = readUInt64LE(buffer, base + 56);
  const flags = buffer.readUInt32LE(base + 64);

  result.asfFileSize = declaredFileSize || undefined;
  result.packetCount = Number(packetCount) || undefined;

  // playDuration is in 100-nanosecond units and INCLUDES the preroll, which is
  // expressed in milliseconds and must be subtracted to get the real duration.
  if (playDuration > 0) {
    const totalSeconds = playDuration / 1e7;
    const prerollSeconds = preroll / 1000;
    const seconds = totalSeconds - prerollSeconds;
    result.playDurationSeconds = totalSeconds;
    result.prerollMs = preroll;
    result.durationSeconds = seconds > 0 ? seconds : totalSeconds;
    if (prerollSeconds > 0) {
      result.durationNote = `playDuration ${totalSeconds.toFixed(3)}s minus ${preroll} ms preroll`;
    }
  }
  if (sendDuration > 0) result.sendDurationSeconds = sendDuration / 1e7;

  // Creation date is a Windows FILETIME (100-ns units since 1601-01-01).
  if (creationDate > 0) {
    const WINDOWS_EPOCH_OFFSET_MS = 11644473600000;
    const ms = Number(creationDate) / 1e4 - WINDOWS_EPOCH_OFFSET_MS;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime()) && date.getFullYear() > 1980 && date.getFullYear() < 2200) {
      result.createdIso = date.toISOString();
    }
  }

  result.broadcast = Boolean(flags & 0x1);
  result.seekable = Boolean(flags & 0x2);

  if (result.durationSeconds !== undefined && fileSize > 0) {
    result.averageBitrateKbps = Math.round((fileSize * 8) / result.durationSeconds / 1000);
  }
}

/**
 * Parse a Stream Properties object.
 * Layout: type GUID(16) errorCorrectionType(16) timeOffset(8) typeDataLen(4)
 *         errorCorrectionLen(4) flags(2) reserved(4) then type-specific data.
 */
function parseStreamProperties(buffer, offset, result) {
  const base = offset + 24;
  if (base + 54 > buffer.length) return;

  const streamTypeGuid = buffer.toString('hex', base, base + 16);
  const typeDataLength = buffer.readUInt32LE(base + 40);
  const typeDataStart = base + 54;

  const kind = STREAM_TYPES[streamTypeGuid];
  if (!kind) return;
  if (typeDataStart + typeDataLength > buffer.length) return;

  result.streamKinds = result.streamKinds ?? [];
  if (!result.streamKinds.includes(kind)) result.streamKinds.push(kind);

  if (kind === 'audio') {
    // WAVEFORMATEX: codec(2) channels(2) sampleRate(4) byteRate(4) blockAlign(2) bits(2)
    if (typeDataLength >= 16) {
      const formatTag = buffer.readUInt16LE(typeDataStart);
      const channels = buffer.readUInt16LE(typeDataStart + 2);
      const sampleRate = buffer.readUInt32LE(typeDataStart + 4);
      const byteRate = buffer.readUInt32LE(typeDataStart + 8);
      const bitsPerSample = buffer.readUInt16LE(typeDataStart + 14);
      const WMA_CODECS = {
        0x0161: 'WMA v2 (WMA 7/8/9 standard)',
        0x0162: 'WMA Pro',
        0x0163: 'WMA Lossless',
        0x0164: 'WMA Voice',
        0x000a: 'WMA Voice',
        0x0160: 'WMA v1',
        0x0055: 'MP3',
        0x0001: 'PCM',
      };
      result.audio = {
        codec: WMA_CODECS[formatTag] ?? `codec 0x${formatTag.toString(16)}`,
        channels,
        sampleRate,
        bitsPerSample: bitsPerSample || undefined,
        bitrateKbps: byteRate > 0 ? Math.round((byteRate * 8) / 1000) : undefined,
      };
    }
  } else if (kind === 'video') {
    // Video type data: width(4) height(4) reserved(1) formatDataSize(2) then BITMAPINFOHEADER-ish
    if (typeDataLength >= 11) {
      const width = buffer.readUInt32LE(typeDataStart);
      const height = buffer.readUInt32LE(typeDataStart + 4);
      result.video = { codec: 'unknown video', width: width || undefined, height: height || undefined };
      // The compressed format FOURCC lives inside the nested format data.
      const formatDataSize = buffer.readUInt16LE(typeDataStart + 9);
      if (typeDataStart + 11 + formatDataSize <= buffer.length && formatDataSize >= 20) {
        const compression = buffer.toString('latin1', typeDataStart + 11 + 16, typeDataStart + 11 + 20);
        if (/^[\x20-\x7e]{4}$/.test(compression) && compression.trim()) {
          result.video.codec = compression.trim();
        }
      }
      if (formatDataSize >= 20 && typeDataStart + 11 + formatDataSize <= buffer.length) {
        const imageSize = buffer.readUInt32LE(typeDataStart + 11 + 20);
        if (imageSize > 0) result.video.frameBytes = imageSize;
      }
    }
  }
}

/** Parse a Content Description object (fixed-width UTF-16LE strings). */
function parseContentDescription(buffer, offset, result) {
  const base = offset + 24;
  if (base + 10 > buffer.length) return;

  const titleLength = buffer.readUInt16LE(base);
  const authorLength = buffer.readUInt16LE(base + 2);
  const copyrightLength = buffer.readUInt16LE(base + 4);
  const descriptionLength = buffer.readUInt16LE(base + 6);
  const ratingLength = buffer.readUInt16LE(base + 8);

  let cursor = base + 10;
  const readField = (length) => {
    // Advance the cursor even when the field is empty, otherwise every later
    // field would be read from the wrong offset.
    if (length === 0) return undefined;
    if (cursor + length > buffer.length) {
      cursor += length;
      return undefined;
    }
    const text = buffer.toString('utf16le', cursor, cursor + length).replace(/\0+$/g, '');
    cursor += length;
    return text || undefined;
  };

  const title = readField(titleLength);
  const author = readField(authorLength);
  const copyright = readField(copyrightLength);
  const description = readField(descriptionLength);
  const rating = readField(ratingLength);

  if (title) result.tags.title = title;
  if (author) result.tags.artist = author;
  if (copyright) result.tags.copyright = copyright;
  if (description) result.tags.comment = description;
  if (rating) result.tags.rating = rating;
}

/** Parse an Extended Content Description object (name/value descriptor list). */
function parseExtendedContentDescription(buffer, offset, result) {
  const base = offset + 24;
  if (base + 2 > buffer.length) return;

  const descriptorCount = buffer.readUInt16LE(base);
  let cursor = base + 2;

  for (let i = 0; i < descriptorCount && cursor + 4 <= buffer.length; i += 1) {
    const nameLength = buffer.readUInt16LE(cursor);
    cursor += 2;
    if (nameLength === 0 || cursor + nameLength + 4 > buffer.length) break;

    const name = buffer.toString('utf16le', cursor, cursor + nameLength).replace(/\0+$/g, '');
    cursor += nameLength;

    const valueType = buffer.readUInt16LE(cursor);
    const valueLength = buffer.readUInt16LE(cursor + 2);
    cursor += 4;

    if (cursor + valueLength > buffer.length) break;
    let value;
    if (valueType === 0) value = buffer.toString('utf16le', cursor, cursor + valueLength).replace(/\0+$/g, '');
    else if (valueType === 2) value = String(buffer.readUInt32LE(cursor));
    else if (valueType === 3) value = String(buffer.readUInt32LE(cursor));
    else if (valueType === 4) value = String(readUInt64LE(buffer, cursor));
    else if (valueType === 5) value = String(buffer.readUInt16LE(cursor));
    cursor += valueLength;

    if (!name || value === undefined || value === '') continue;
    const key = name.toLowerCase();
    const mapped =
      key === 'wm/albumtitle' ? 'album'
        : key === 'wm/year' ? 'year'
          : key === 'wm/tracknumber' ? 'trackNumber'
            : key === 'wm/genre' ? 'genre'
              : key === 'wm/encodingtime' ? 'encodingTime'
                : key.startsWith('wm/') ? `wm:${name.slice(3)}` : `asf:${name}`;
    if (result.tags[mapped] === undefined) result.tags[mapped] = value;
  }
}

/** True when the leading bytes are an ASF Header Object. */
export function looksLikeAsf(buffer) {
  return buffer.length >= 16 && buffer.toString('hex', 0, 16) === GUID.header;
}
