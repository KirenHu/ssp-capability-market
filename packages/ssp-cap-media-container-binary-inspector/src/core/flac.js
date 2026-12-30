/**
 * Native FLAC parser.
 *
 * Layout: "fLaC" magic, then a chain of metadata blocks (STREAMINFO first,
 * always), then audio frames. Also handles the case where a FLAC stream is
 * carried in an Ogg container by reporting the shared STREAMINFO fields.
 *
 * The STREAMINFO block is a bit-packed 34-byte structure, so this parser uses
 * explicit bit reads rather than byte offsets.
 *
 * Pure Node: reads only, never writes.
 */

/** FLAC metadata block types. */
const BLOCK_TYPES = {
  0: 'STREAMINFO',
  1: 'PADDING',
  2: 'APPLICATION',
  3: 'SEEKTABLE',
  4: 'VORBIS_COMMENT',
  5: 'CUESHEET',
  6: 'PICTURE',
  7: 'INVALID',
};

/** Bit reader over a buffer, MSB-first (FLAC's bit order). */
class BitReader {
  constructor(buffer, byteOffset = 0) {
    this.buffer = buffer;
    this.bitOffset = byteOffset * 8;
  }

  /** Read `count` bits as an unsigned number (up to 32 bits safely). */
  read(count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) {
      const byteIndex = this.bitOffset >> 3;
      if (byteIndex >= this.buffer.length) throw new Error('unexpected end of FLAC data');
      const bit = (this.buffer[byteIndex] >> (7 - (this.bitOffset & 7))) & 1;
      value = value * 2 + bit;
      this.bitOffset += 1;
    }
    return value;
  }

  /** Skip bits without materializing a value (avoids 32-bit overflow). */
  skip(count) {
    this.bitOffset += count;
  }
}

/**
 * Parse the 34-byte STREAMINFO block.
 * Field layout (bits): minBlock(16) maxBlock(16) minFrame(24) maxFrame(24)
 * sampleRate(20) channels-1(3) bitsPerSample-1(5) totalSamples(36) md5(128)
 * @param {Buffer} buffer
 * @param {number} offset - byte offset of the block payload
 */
function parseStreamInfo(buffer, offset) {
  const reader = new BitReader(buffer, offset);

  const minBlockSize = reader.read(16);
  const maxBlockSize = reader.read(16);
  const minFrameSize = reader.read(24);
  const maxFrameSize = reader.read(24);
  const sampleRate = reader.read(20);
  const channels = reader.read(3) + 1;
  const bitsPerSample = reader.read(5) + 1;

  // totalSamples is 36 bits, which exceeds the safe range of a bit loop only
  // in theory (2^36); read it in two halves to stay exact.
  const high = reader.read(4);
  const low = reader.read(32);
  const totalSamples = high * 4294967296 + low;

  reader.skip(128); // MD5 signature

  const result = {
    minBlockSize,
    maxBlockSize,
    minFrameSize,
    maxFrameSize,
    sampleRate,
    channels,
    bitsPerSample,
    totalSamples,
  };

  result.durationSeconds = sampleRate > 0 ? totalSamples / sampleRate : undefined;
  if (result.durationSeconds !== undefined) {
    // Uncompressed bitrate = sampleRate * channels * bitsPerSample. The real
    // compressed bitrate needs the file size, which the caller fills in.
    result.uncompressedBitrateKbps = Math.round((sampleRate * channels * bitsPerSample) / 1000);
  }

  return result;
}

/**
 * Parse a FLAC VORBIS_COMMENT block.
 * Unlike Ogg Vorbis (little-endian), FLAC stores these length prefixes
 * little-endian as well, so the same reader works for both.
 * @param {Buffer} buffer
 * @param {number} offset - payload start
 * @param {number} length - payload length
 */
function parseVorbisComment(buffer, offset, length) {
  const end = Math.min(offset + length, buffer.length);
  const tags = {};
  let cursor = offset;

  if (cursor + 4 > end) return tags;
  const vendorLength = buffer.readUInt32LE(cursor);
  cursor += 4;
  if (vendorLength > 0 && cursor + vendorLength <= end) {
    const vendor = buffer.toString('utf8', cursor, cursor + vendorLength);
    if (vendor) tags.encoder = vendor;
    cursor += vendorLength;
  }

  if (cursor + 4 > end) return tags;
  const commentCount = buffer.readUInt32LE(cursor);
  cursor += 4;

  for (let i = 0; i < commentCount && cursor + 4 <= end; i += 1) {
    const commentLength = buffer.readUInt32LE(cursor);
    cursor += 4;
    if (commentLength <= 0 || cursor + commentLength > end) break;

    const comment = buffer.toString('utf8', cursor, cursor + commentLength);
    cursor += commentLength;

    const separator = comment.indexOf('=');
    if (separator <= 0) continue;
    const key = comment.slice(0, separator).toLowerCase();
    const value = comment.slice(separator + 1);
    if (!value) continue;

    // Map common Vorbis field names to friendly tag names.
    const mapped =
      key === 'tracknumber' ? 'trackNumber'
        : key === 'discnumber' ? 'discNumber'
          : key === 'albumartist' ? 'albumArtist'
            : key === 'date' ? 'year'
              : key;
    if (tags[mapped] === undefined) tags[mapped] = value;
  }

  return tags;
}

/**
 * Parse a FLAC STREAMINFO payload that starts at a known offset.
 * Exported so the Ogg parser can reuse it for Ogg-encapsulated FLAC.
 * @param {Buffer} buffer
 * @param {number} offset
 */
export function parseFlacStreamInfo(buffer, offset) {
  return parseStreamInfo(buffer, offset);
}

/**
 * Parse a native FLAC file.
 * @param {Buffer} buffer - the file head
 * @returns {object} structured description
 */
export function parseFlac(buffer) {
  if (buffer.length < 4) throw new Error('file too small to be FLAC');
  if (buffer.toString('latin1', 0, 4) !== 'fLaC') {
    throw new Error('missing fLaC signature');
  }

  const result = { container: 'FLAC', tags: {}, warnings: [], blocks: [] };
  let offset = 4;
  let sawStreamInfo = false;

  // Metadata blocks: 1 byte (last-block flag + type), 3 bytes big-endian length.
  while (offset + 4 <= buffer.length) {
    const header = buffer[offset];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3];
    const payloadStart = offset + 4;

    result.blocks.push(`${BLOCK_TYPES[type] ?? type}(${length})`);

    if (payloadStart + length > buffer.length) {
      result.warnings.push(
        `${BLOCK_TYPES[type] ?? `block ${type}`} extends past the bytes read; raise headBytes for full metadata`,
      );
      break;
    }

    if (type === 0 && !sawStreamInfo) {
      if (length < 34) throw new Error('STREAMINFO block is shorter than the required 34 bytes');
      Object.assign(result, parseStreamInfo(buffer, payloadStart));
      sawStreamInfo = true;
    } else if (type === 4) {
      Object.assign(result.tags, parseVorbisComment(buffer, payloadStart, length));
    } else if (type === 6 && length >= 32) {
      // PICTURE block: type(4) mimeLen(4) mime descLen(4) desc width(4) height(4)
      // depth(4) colors(4) dataLen(4) data. Each variable-length field must be
      // skipped by its own declared length before reading the next integer.
      try {
        const mimeLength = buffer.readUInt32BE(payloadStart + 4);
        const mime = buffer.toString('latin1', payloadStart + 8, payloadStart + 8 + mimeLength);
        let cursor = payloadStart + 8 + mimeLength;
        const descLength = buffer.readUInt32BE(cursor);
        cursor += 4 + descLength;
        const width = buffer.readUInt32BE(cursor);
        const height = buffer.readUInt32BE(cursor + 4);
        result.coverArt = `${mime || 'image'} ${width}x${height}`;
      } catch {
        result.coverArt = '<image data present>';
      }
    }

    if (isLast) break;
    offset = payloadStart + length;
  }

  if (!sawStreamInfo) result.warnings.push('no STREAMINFO block found');
  if (result.sampleRate && result.sampleRate > 655350) {
    result.warnings.push(`implausible sample rate ${result.sampleRate} Hz read from STREAMINFO`);
  }

  return result;
}
