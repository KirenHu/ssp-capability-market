/**
 * Ogg container parser: identifies the codec carried in an Ogg bitstream and
 * extracts its properties from the codec's identification header.
 *
 * Ogg is a page-structured container. Each page starts with "OggS" and carries
 * one or more segments; the packet boundaries are described by the segment
 * table's lacing values. Crucially, a single logical packet may span multiple
 * pages, and the first page normally contains the codec identification header.
 *
 * Supported codecs: Vorbis, Opus, FLAC (Ogg-encapsulated), Theora, Speex,
 * and Skeleton (a metadata-only stream).
 *
 * Pure Node: reads only, never writes.
 */

/** Codec identification magic strings that appear at a packet start. */
const CODECS = [
  { magic: '\x01vorbis', name: 'Vorbis' },
  { magic: 'OpusHead', name: 'Opus' },
  { magic: '\x7fFLAC', name: 'FLAC' },
  { magic: '\x80theora', name: 'Theora' },
  { magic: 'Speex   ', name: 'Speex' },
  { magic: 'fishead\0', name: 'Skeleton' },
  { magic: 'YUV4MPEG', name: 'YUV4MPEG' },
  { magic: '\x80kate\0\0\0', name: 'Kate' },
  { magic: 'PCM     ', name: 'PCM' },
  { magic: 'CMML\0\0\0\0', name: 'CMML' },
  { magic: '\x01video\0', name: 'OggUVS' },
  { magic: 'BBCD\0', name: 'Dirac' },
];

/** Identify the codec from a packet's leading bytes. */
function identifyCodec(packet) {
  for (const codec of CODECS) {
    const magic = Buffer.from(codec.magic, 'latin1');
    if (packet.length >= magic.length && packet.subarray(0, magic.length).equals(magic)) {
      return codec.name;
    }
  }
  return undefined;
}

/**
 * Parse an Ogg page header at `offset`.
 * @returns {{headerSize: number, bodySize: number, continued: boolean, headerType: number, granule: bigint, serial: number, sequence: number} | undefined}
 */
function parsePageHeader(buffer, offset) {
  if (offset + 27 > buffer.length) return undefined;
  if (buffer.toString('latin1', offset, offset + 4) !== 'OggS') return undefined;
  if (buffer[offset + 4] !== 0) return undefined; // stream structure version must be 0

  const headerType = buffer[offset + 5];
  const granule = buffer.readBigInt64LE(offset + 6);
  const serial = buffer.readUInt32LE(offset + 14);
  const sequence = buffer.readUInt32LE(offset + 18);
  const segmentCount = buffer[offset + 26];

  const tableStart = offset + 27;
  if (tableStart + segmentCount > buffer.length) return undefined;

  let bodySize = 0;
  for (let i = 0; i < segmentCount; i += 1) bodySize += buffer[tableStart + i];

  return {
    headerSize: 27 + segmentCount,
    bodySize,
    headerType,
    continued: (headerType & 0x1) !== 0,
    granule,
    serial,
    sequence,
    segmentCount,
  };
}

/** Parse a Vorbis identification header. */
function parseVorbisId(packet) {
  // \x01vorbis(7) version(4) channels(1) sampleRate(4) brMax(4) brNominal(4) brMin(4)
  if (packet.length < 30) return undefined;
  const channels = packet.readUInt8(11);
  const sampleRate = packet.readUInt32LE(12);
  const bitrateMax = packet.readInt32LE(16);
  const bitrateNominal = packet.readInt32LE(20);
  const bitrateMin = packet.readInt32LE(24);
  return {
    codec: 'Vorbis',
    channels,
    sampleRate,
    bitrateNominal: bitrateNominal > 0 ? bitrateNominal : undefined,
    bitrateKbps: bitrateNominal > 0 ? Math.round(bitrateNominal / 1000) : undefined,
    bitrateRange: bitrateMin > 0 && bitrateMax > 0
      ? `${Math.round(bitrateMin / 1000)}-${Math.round(bitrateMax / 1000)} kbps`
      : undefined,
  };
}

/**
 * Parse an Opus identification header.
 * Opus is always 48 kHz for the granule clock, but the header may declare an
 * original input sample rate, which is NOT the decoding rate.
 */
function parseOpusHead(packet) {
  // OpusHead(8) version(1) channels(1) preSkip(2) inputSampleRate(4) gain(2) map(1)
  if (packet.length < 19) return undefined;
  const channels = packet.readUInt8(9);
  const preSkip = packet.readUInt16LE(10);
  const inputSampleRate = packet.readUInt32LE(12);
  const mappingFamily = packet.readUInt8(18);
  return {
    codec: 'Opus',
    channels,
    // Opus always decodes at 48 kHz; report that as the true sample rate and
    // surface the declared input rate separately so the two are not confused.
    sampleRate: 48000,
    inputSampleRate: inputSampleRate || undefined,
    preSkip,
    channelMappingFamily: mappingFamily,
  };
}

/**
 * Parse an Ogg-encapsulated FLAC identification packet.
 * \x7fFLAC(5) major(1) minor(1) headerCount(2) then "fLaC" + STREAMINFO block.
 */
function parseOggFlacId(packet, streamInfoParser) {
  if (packet.length < 51) return undefined;
  const major = packet.readUInt8(5);
  const minor = packet.readUInt8(6);
  const headerCount = packet.readUInt16BE(7);
  if (packet.toString('latin1', 9, 13) !== 'fLaC') return undefined;

  // The STREAMINFO metadata block header (4 bytes) precedes the 34-byte body.
  const streamInfo = streamInfoParser(packet, 17);
  return {
    codec: 'FLAC (Ogg-encapsulated)',
    ...streamInfo,
    flacVersion: `${major}.${minor}`,
    headerPacketCount: headerCount,
  };
}

/** Parse a Theora identification header. */
function parseTheoraId(packet) {
  // \x80theora(7) vmaj(1) vmin(1) vrev(1) fmbw(2) fmbh(2) picw(3) pich(3) ...
  if (packet.length < 42) return undefined;
  const versionMajor = packet.readUInt8(7);
  const versionMinor = packet.readUInt8(8);
  const versionRevision = packet.readUInt8(9);
  const frameWidth = packet.readUInt16BE(10) * 16;
  const frameHeight = packet.readUInt16BE(12) * 16;

  // Picture dimensions are 24-bit big-endian fields.
  const picWidth = (packet.readUInt8(14) << 16) | (packet.readUInt8(15) << 8) | packet.readUInt8(16);
  const picHeight = (packet.readUInt8(17) << 16) | (packet.readUInt8(18) << 8) | packet.readUInt8(19);

  // Frame rate is a 32-bit numerator over a 32-bit denominator.
  const fpsNumerator = packet.readUInt32BE(22);
  const fpsDenominator = packet.readUInt32BE(26);

  return {
    codec: 'Theora',
    codecVersion: `${versionMajor}.${versionMinor}.${versionRevision}`,
    width: picWidth || frameWidth,
    height: picHeight || frameHeight,
    frameRate: fpsDenominator > 0 ? fpsNumerator / fpsDenominator : undefined,
  };
}

/** Parse a Speex identification header. */
function parseSpeexId(packet) {
  if (packet.length < 80) return undefined;
  const version = packet.toString('latin1', 8, 28).replace(/\0+$/, '');
  const versionId = packet.readInt32LE(28);
  const channels = packet.readInt32LE(48);
  const sampleRate = packet.readInt32LE(36);
  return {
    codec: 'Speex',
    speexVersion: version || undefined,
    speexVersionId: versionId,
    channels,
    sampleRate,
  };
}

/**
 * Parse an Ogg bitstream.
 * @param {Buffer} buffer - the file head (must contain the first pages)
 * @param {(buffer: Buffer, offset: number) => object} streamInfoParser - FLAC STREAMINFO reader, injected to avoid a circular import
 * @returns {object} structured description
 */
export function parseOgg(buffer, streamInfoParser) {
  if (buffer.length < 27) throw new Error('file too small to be an Ogg stream');
  if (buffer.toString('latin1', 0, 4) !== 'OggS') throw new Error('missing OggS capture pattern');

  const result = { container: 'Ogg', tags: {}, warnings: [], streams: [] };

  // Walk pages, accumulating packets. A packet is complete when a lacing value
  // below 255 is seen; a run of 255s means the packet continues.
  let offset = 0;
  let packet = [];
  let pageCount = 0;
  const streamsBySerial = new Map();
  let lastGranule = 0n;
  let maxGranuleSerial;

  while (offset + 27 <= buffer.length) {
    const header = parsePageHeader(buffer, offset);
    if (!header) break;

    const bodyStart = offset + header.headerSize;
    if (bodyStart + header.bodySize > buffer.length) {
      result.warnings.push('final Ogg page extends past the bytes read; report is based on the pages present');
      break;
    }

    pageCount += 1;
    let stream = streamsBySerial.get(header.serial);
    if (!stream) {
      stream = { serial: header.serial, pageCount: 0, packets: 0, codec: undefined, bos: false };
      streamsBySerial.set(header.serial, stream);
    }
    stream.pageCount += 1;
    if ((header.headerType & 0x2) !== 0) stream.bos = true;

    if (header.granule !== -1n) {
      lastGranule = header.granule;
      maxGranuleSerial = header.serial;
    }

    // Read the lacing table and split this page's body into segments.
    const tableStart = offset + 27;
    let bodyCursor = bodyStart;
    for (let i = 0; i < header.segmentCount; i += 1) {
      const lacing = buffer[tableStart + i];
      packet.push(buffer.subarray(bodyCursor, bodyCursor + lacing));
      bodyCursor += lacing;

      if (lacing < 255) {
        // Packet complete.
        const full = Buffer.concat(packet);
        packet = [];
        stream.packets += 1;

        // The FIRST packet of a stream is its identification header. Later
        // packets are comment/setup headers, which do not carry the
        // identification magic, so dispatch on the stream's known codec
        // instead of trying to re-identify each packet from scratch.
        if (!stream.codec) {
          const codec = identifyCodec(full);
          if (codec) {
            stream.codec = codec;
            const details = describeCodecPacket(codec, full, streamInfoParser);
            if (details) Object.assign(result, details);
          }
          continue;
        }

        if (stream.codec === 'Vorbis') {
          // Packet type 3 is the comment header; 5 is the setup header.
          if (full[0] === 0x03 && full.subarray(1, 7).toString('latin1') === 'vorbis') {
            Object.assign(result.tags, parseVorbisCommentPacket(full));
          }
        } else if (stream.codec === 'Opus') {
          if (full.subarray(0, 8).toString('latin1') === 'OpusTags') {
            Object.assign(result.tags, parseOpusTags(full));
          }
        } else if (stream.codec === 'FLAC') {
          // Subsequent FLAC metadata blocks: a 4-byte block header + payload.
          if (full.length > 4 && (full[0] & 0x7f) === 4) {
            Object.assign(result.tags, parseFlacVorbisComment(full, 4));
          }
        }
      }
    }

    offset = bodyStart + header.bodySize;
    if (pageCount > 4096) {
      result.warnings.push('stopped after 4096 Ogg pages');
      break;
    }
  }

  if (pageCount === 0) throw new Error('no valid Ogg page header found');

  result.pageCount = pageCount;
  result.streamCount = streamsBySerial.size;
  result.streams = [...streamsBySerial.values()].map((s) => ({
    serial: s.serial,
    codec: s.codec ?? 'unknown',
    pages: s.pageCount,
    packets: s.packets,
  }));

  if (!result.codec && result.streams.length > 0) {
    const known = result.streams.find((s) => s.codec !== 'unknown');
    if (known) result.codec = known.codec;
  }

  result.lastGranulePosition = lastGranule.toString();
  if (maxGranuleSerial !== undefined) result.lastGranuleSerial = maxGranuleSerial;

  if (packet.length > 0) {
    result.warnings.push('the final packet is incomplete in the bytes read; its properties may be missing');
  }

  result.granuleNote =
    'Ogg stores a codec-specific granule position rather than a time; duration is not derived here because it needs the last page of the file';

  return result;
}

/** Build the property object for a codec identification packet. */
function describeCodecPacket(codec, packet, streamInfoParser) {
  if (codec === 'Vorbis') return parseVorbisId(packet);
  if (codec === 'Opus') return parseOpusHead(packet);
  if (codec === 'FLAC') return parseOggFlacId(packet, streamInfoParser);
  if (codec === 'Theora') return parseTheoraId(packet);
  if (codec === 'Speex') return parseSpeexId(packet);
  return { codec };
}

/**
 * Parse a Vorbis comment header packet (type 3) into tags.
 * Layout after the 7-byte signature: vendorLen(4) vendor commentCount(4) then
 * commentLen(4) + "KEY=value" pairs, then a framing bit.
 */
function parseVorbisCommentPacket(packet) {
  // \x03vorbis(7) then the shared Vorbis comment body.
  return parseVorbisCommentBody(packet, 7);
}

/** Parse an OpusTags packet (the Opus equivalent of a Vorbis comment). */
function parseOpusTags(packet) {
  // OpusTags(8) then the same length-prefixed comment body.
  return parseVorbisCommentBody(packet, 8);
}

/** Shared length-prefixed comment reader used by Vorbis/Opus/FLAC blocks. */
function parseVorbisCommentBody(packet, start) {
  const tags = {};
  let cursor = start;

  if (cursor + 4 > packet.length) return tags;
  const vendorLength = packet.readUInt32LE(cursor);
  cursor += 4;
  if (cursor + vendorLength > packet.length) return tags;
  const vendor = packet.toString('utf8', cursor, cursor + vendorLength);
  if (vendor) tags.encoder = vendor;
  cursor += vendorLength;

  if (cursor + 4 > packet.length) return tags;
  const count = packet.readUInt32LE(cursor);
  cursor += 4;

  for (let i = 0; i < count && cursor + 4 <= packet.length; i += 1) {
    const length = packet.readUInt32LE(cursor);
    cursor += 4;
    if (length <= 0 || cursor + length > packet.length) break;

    const comment = packet.toString('utf8', cursor, cursor + length);
    cursor += length;

    const separator = comment.indexOf('=');
    if (separator <= 0) continue;
    const key = comment.slice(0, separator).toLowerCase();
    const value = comment.slice(separator + 1);
    if (!value) continue;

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
 * Parse FLAC metadata block content that follows a 4-byte block header inside
 * an Ogg packet (reuses the Vorbis-comment layout).
 */
function parseFlacVorbisComment(packet, payloadStart) {
  return parseVorbisCommentBody(packet, payloadStart);
}

/** Check whether the leading bytes look like an Ogg page. */
export function looksLikeOgg(buffer) {
  return buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'OggS';
}
