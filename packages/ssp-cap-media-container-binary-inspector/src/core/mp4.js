/**
 * ISO Base Media File Format (MP4 / MOV / M4A / M4V / 3GP) box parser.
 *
 * Walks the real box tree rather than trusting the file extension, and reads
 * duration, codecs, track layout, and the iTunes-style metadata atoms. Pure
 * Node: no ffmpeg, no native bindings, no writes.
 */

/** Read a big-endian unsigned integer of `size` bytes at `offset`. */
function readUInt(buffer, offset, size) {
  if (size === 8) {
    const high = buffer.readUInt32BE(offset);
    const low = buffer.readUInt32BE(offset + 4);
    return high * 2 ** 32 + low;
  }
  if (size === 4) return buffer.readUInt32BE(offset);
  if (size === 3) return buffer.readUIntBE(offset, 3);
  if (size === 2) return buffer.readUInt16BE(offset);
  return buffer.readUInt8(offset);
}

/** Read a signed big-endian integer of `size` bytes at `offset`. */
function readInt(buffer, offset, size) {
  if (size === 4) return buffer.readInt32BE(offset);
  if (size === 2) return buffer.readInt16BE(offset);
  return buffer.readInt8(offset);
}

/**
 * Parse the direct children of one box container.
 * @returns {{ type: string, start: number, size: number, headerSize: number, bodyStart: number, bodyEnd: number }[]}
 */
function parseBoxes(buffer, start, end) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    let headerSize = 8;

    if (size === 1) {
      // 64-bit extended size follows the type.
      if (offset + 16 > end) break;
      size = readUInt(buffer, offset + 8, 8);
      headerSize = 16;
    } else if (size === 0) {
      // Box extends to the end of the enclosing container.
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) break;
    boxes.push({
      type,
      start: offset,
      size,
      headerSize,
      bodyStart: offset + headerSize,
      bodyEnd: offset + size,
    });
    offset += size;
  }
  return boxes;
}

/** Find the first direct child of a given type, or undefined. */
function findBox(buffer, start, end, type) {
  return parseBoxes(buffer, start, end).find((box) => box.type === type);
}

/** Find all direct children of a given type. */
function findBoxes(buffer, start, end, type) {
  return parseBoxes(buffer, start, end).filter((box) => box.type === type);
}

/**
 * Resolve a slash-separated box path (e.g. `moov/trak/mdia`), descending
 * through the container hierarchy.
 */
function resolvePath(buffer, start, end, path) {
  let current = { bodyStart: start, bodyEnd: end };
  for (const segment of path.split('/')) {
    const next = findBox(buffer, current.bodyStart, current.bodyEnd, segment);
    if (!next) return undefined;
    current = next;
  }
  return current;
}

/** Convert a 1904-epoch Mac timestamp (seconds) to an ISO date string. */
function macTimeToIso(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const unixSeconds = seconds - 2082844800;
  if (unixSeconds <= 0) return undefined;
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

/**
 * Decode a `mvhd`/`mdhd`/`tkhd` header into its shared fields.
 * Handles version 0 (32-bit) and version 1 (64-bit) layouts.
 */
function parseHeaderBox(buffer, box) {
  if (box.bodyEnd < box.bodyStart + 20) return { version: 0 };
  const version = buffer.readUInt8(box.bodyStart);
  if (version === 1 && box.bodyEnd < box.bodyStart + 32) return { version: 1 };
  let offset = box.bodyStart + 4; // version + flags
  const result = { version };

  if (version === 1) {
    result.creationTime = readUInt(buffer, offset, 8);
    result.modificationTime = readUInt(buffer, offset + 8, 8);
    result.timescale = buffer.readUInt32BE(offset + 16);
    result.duration = readUInt(buffer, offset + 20, 8);
    offset += 28;
  } else {
    result.creationTime = buffer.readUInt32BE(offset);
    result.modificationTime = buffer.readUInt32BE(offset + 4);
    result.timescale = buffer.readUInt32BE(offset + 8);
    result.duration = buffer.readUInt32BE(offset + 12);
    offset += 16;
  }

  result.creationIso = macTimeToIso(result.creationTime);
  result.modificationIso = macTimeToIso(result.modificationTime);
  result.durationSeconds =
    result.timescale > 0 ? result.duration / result.timescale : undefined;
  return result;
}

/** Format a 15.16 fixed-point value (matrix / volume fields) as a number. */
function fixed1616(value) {
  return value / 65536;
}

/**
 * Parse the `hdlr` box to learn a track's handler type.
 * `vide` = video, `soun` = audio, `text`/`sbtl` = subtitles.
 */
function parseHdlr(buffer, box) {
  const handlerType = buffer.toString('latin1', box.bodyStart + 8, box.bodyStart + 12);
  // Handler name is a length-prefixed (or NUL-terminated) string at the tail.
  let name;
  const nameStart = box.bodyStart + 24;
  if (nameStart < box.bodyEnd) {
    const length = buffer.readUInt8(nameStart);
    if (length > 0 && nameStart + 1 + length <= box.bodyEnd) {
      name = buffer.toString('utf8', nameStart + 1, nameStart + 1 + length);
    }
  }
  const kinds = { vide: 'video', soun: 'audio', text: 'text', sbtl: 'subtitle', subt: 'subtitle', meta: 'metadata', tmcd: 'timecode' };
  return { handlerType, kind: kinds[handlerType] ?? handlerType, name: name || undefined };
}

/** Parse an `stsd` sample-description box into per-codec details. */
function parseStsd(buffer, box) {
  const entryCount = buffer.readUInt32BE(box.bodyStart + 4);
  const entries = [];
  let offset = box.bodyStart + 8;

  for (let i = 0; i < entryCount && offset + 8 <= box.bodyEnd; i += 1) {
    const size = buffer.readUInt32BE(offset);
    const format = buffer.toString('latin1', offset + 4, offset + 8);
    if (size < 8 || offset + size > box.bodyEnd) break;

    const entry = { format };
    // Sample entry layout (ISO-BMFF AudioSampleEntry/VisualSampleEntry):
    //   [0..6)   reserved
    //   [6..8)   data reference index
    //   [8..16)  version, revision, vendor      (audio only)
    //   [16..18) channel count                  (audio) / preDefined (video)
    //   [18..20) sample size                    (audio)
    //   [24..26) width   / [26..28) height      (video only)
    //   [24..28) sample rate as 16.16 fixed     (audio only)
    // The 78-byte body always precedes any codec-specific child boxes.
    const bodyStart = offset + 8;
    if (bodyStart + 78 <= box.bodyEnd) {
      const isVisual = ['avc1', 'avc3', 'hvc1', 'hev1', 'mp4v', 'vp08', 'vp09', 'av01', 's263'].includes(format);
      if (isVisual) {
        entry.width = buffer.readUInt16BE(bodyStart + 24);
        entry.height = buffer.readUInt16BE(bodyStart + 26);
        entry.sampleSize = buffer.readUInt16BE(bodyStart + 18);
      } else {
        entry.channelCount = buffer.readUInt16BE(bodyStart + 16);
        entry.sampleSize = buffer.readUInt16BE(bodyStart + 18);
        entry.sampleRate = fixed1616(buffer.readUInt32BE(bodyStart + 24));
        // version 1/2 audio entries carry the true rate in the extension:
        // sampleRate(16.16) + channelCount(4) + 0x7F000000.
        const entryVersion = buffer.readUInt16BE(bodyStart + 8);
        if (entryVersion > 0 && bodyStart + 78 + 12 <= box.bodyEnd) {
          const extRate = fixed1616(buffer.readUInt32BE(bodyStart + 78 + 4));
          const extConstant = buffer.readUInt32BE(bodyStart + 78 + 8);
          if (extRate > 0 && extConstant === 0x7f000000) {
            entry.sampleRate = extRate;
            entry.channelCount = buffer.readUInt32BE(bodyStart + 78);
          }
        }
      }

      // Video entries nest `avcC`/`hvcC`; audio entries nest `esds`.
      const childStart = bodyStart + 78;
      const children = parseBoxes(buffer, childStart, offset + size);
      for (const child of children) {
        if (child.type === 'avcC' && child.bodyEnd >= child.bodyStart + 4) {
          entry.avcProfile = buffer.readUInt8(child.bodyStart + 1);
          entry.avcLevel = buffer.readUInt8(child.bodyStart + 3);
        }
        if (child.type === 'esds') {
          // Object type indicator (0x40 = AAC) sits after a variable tag header.
          const slice = buffer.subarray(child.bodyStart, child.bodyEnd);
          for (let j = 0; j + 1 < slice.length; j += 1) {
            if (slice[j] === 0x04 && slice[j + 1] === 0x40) {
              entry.objectType = 'AAC';
              break;
            }
          }
        }
        if (child.type === 'hvcC') entry.codecFamily = 'HEVC';
        if (child.type === 'dOps') entry.codecFamily = 'Opus';
      }
    }
    entries.push(entry);
    offset += size;
  }
  return entries;
}

/** Recursively convert an iTunes metadata atom tree into a plain object. */
function parseIlstValue(buffer, box) {
  const children = parseBoxes(buffer, box.bodyStart, box.bodyEnd);
  const data = children.find((child) => child.type === 'data');
  if (!data) return undefined;

  const wellKnownType = buffer.readUInt32BE(data.bodyStart);
  const payloadStart = data.bodyStart + 8;
  const payloadEnd = data.bodyEnd;

  // Type 1 = UTF-8 text; type 21/22 = signed/unsigned integer; 13/14 = JPEG/PNG.
  if (wellKnownType === 1) {
    return buffer.toString('utf8', payloadStart, payloadEnd).replace(/\0+$/, '');
  }
  if (wellKnownType === 21) {
    const bytes = payloadEnd - payloadStart;
    return bytes > 0 ? readInt(buffer, payloadStart, Math.min(bytes, 4)) : undefined;
  }
  if (wellKnownType === 22) {
    const bytes = payloadEnd - payloadStart;
    return bytes > 0 ? readUInt(buffer, payloadStart, Math.min(bytes, 8)) : undefined;
  }
  if (wellKnownType === 13 || wellKnownType === 14) {
    return `<image data, ${payloadEnd - payloadStart} bytes>`;
  }
  return undefined;
}

/** Read the iTunes `ilst` atom list into named fields. */
function parseIlst(buffer, box) {
  const atoms = {};
  for (const item of parseBoxes(buffer, box.bodyStart, box.bodyEnd)) {
    // `----` freeform atoms carry a `mean`/`name` pair.
    if (item.type === '----') {
      const children = parseBoxes(buffer, item.bodyStart, item.bodyEnd);
      const mean = children.find((child) => child.type === 'mean');
      const key = children.find((child) => child.type === 'name');
      const value = children.find((child) => child.type === 'data');
      if (mean && key && value) {
        const domain = buffer.toString('utf8', mean.bodyStart + 4, mean.bodyEnd);
        const field = buffer.toString('utf8', key.bodyStart + 4, key.bodyEnd);
        atoms[`${domain}:${field}`] = parseIlstValue(buffer, item);
      }
      continue;
    }
    const value = parseIlstValue(buffer, item);
    if (value !== undefined) atoms[item.type] = value;
  }
  return atoms;
}

/** Map iTunes atom codes to friendly tag names. */
const TAG_NAMES = {
  '\xa9nam': 'title',
  '\xa9ART': 'artist',
  '\xa9alb': 'album',
  '\xa9day': 'year',
  '\xa9gen': 'genre',
  '\xa9cmt': 'comment',
  '\xa9too': 'encoder',
  '\xa9wrt': 'composer',
  trkn: 'trackNumber',
  disk: 'discNumber',
  gnre: 'genreId',
  covr: 'coverArt',
  tmpo: 'tempo',
  cprt: 'copyright',
  desc: 'description',
  ldes: 'longDescription',
};

/** True when `offset` looks like the start of a plausible child box header. */
function looksLikeBoxHeader(buffer, offset, end) {
  if (offset + 8 > end) return false;
  const size = buffer.readUInt32BE(offset);
  const type = buffer.toString('latin1', offset + 4, offset + 8);
  if (!/^[\x20-\x7e]{4}$/.test(type)) return false;
  if (size === 0) return true;
  if (size === 1) return offset + 16 <= end;
  return size >= 8 && offset + size <= end;
}

/**
 * Resolve the `meta` box's child region. ISO-BMFF defines `meta` as a FullBox
 * (4 bytes of version+flags before its children), but QuickTime-style files
 * write it as a plain box. Detect which layout is actually present.
 */
function metaChildrenRange(buffer, meta) {
  const withSkip = meta.bodyStart + 4;
  if (looksLikeBoxHeader(buffer, withSkip, meta.bodyEnd)) {
    return { start: withSkip, end: meta.bodyEnd };
  }
  return { start: meta.bodyStart, end: meta.bodyEnd };
}

/**
 * Parse a QuickTime `keys` box, which maps the numeric indices used by a
 * metadata `ilst` to real key names (e.g. 1 -> `com.apple.quicktime.model`).
 * @returns {Map<number, string>} index -> key name
 */
function parseKeys(buffer, box) {
  const keys = new Map();
  const entryCount = buffer.readUInt32BE(box.bodyStart + 4);
  let offset = box.bodyStart + 8;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 8 > box.bodyEnd) break;
    const size = buffer.readUInt32BE(offset);
    if (size < 8 || offset + size > box.bodyEnd) break;
    // 4-byte namespace + 4-byte key name, already included in `size`.
    keys.set(i + 1, buffer.toString('utf8', offset + 8, offset + size));
    offset += size;
  }
  return keys;
}

/** Friendly names for the common `com.apple.quicktime.*` mdta keys. */
const MDTA_NAMES = {
  'com.apple.quicktime.model': 'model',
  'com.apple.quicktime.software': 'encoder',
  'com.apple.quicktime.make': 'make',
  'com.apple.quicktime.creationdate': 'creationDate',
  'com.apple.quicktime.author': 'author',
  'com.apple.quicktime.title': 'title',
  'com.apple.quicktime.comment': 'comment',
  'com.apple.quicktime.copyright': 'copyright',
  'com.apple.quicktime.location.ISO6709': 'location',
  'com.android.version': 'androidVersion',
  'com.android.manufacturer': 'manufacturer',
  'com.android.model': 'model',
};

/**
 * Parse an `ilst` written in the QuickTime mdta style, where each item is
 * identified by a numeric index into the sibling `keys` box.
 * @returns {object} resolved tag map
 */
function parseMdtaIlst(buffer, box, keys) {
  const tags = {};
  for (const item of parseBoxes(buffer, box.bodyStart, box.bodyEnd)) {
    const index = item.type.charCodeAt(3) | (item.type.charCodeAt(2) << 8)
      | (item.type.charCodeAt(1) << 16) | (item.type.charCodeAt(0) << 24);
    const rawKey = keys.get(index >>> 0);
    if (!rawKey) continue;
    const value = parseIlstValue(buffer, item);
    if (value === undefined || value === '') continue;
    const name = MDTA_NAMES[rawKey] ?? rawKey;
    tags[name] = value;
  }
  return tags;
}

/**
 * Compute the total duration from the movie header.
 * @returns {number|undefined} seconds
 */
function movieDuration(buffer, moov) {
  const mvhd = findBox(buffer, moov.bodyStart, moov.bodyEnd, 'mvhd');
  if (!mvhd) return undefined;
  return parseHeaderBox(buffer, mvhd).durationSeconds;
}

/**
 * Parse one ISO-BMFF file buffer.
 * @param {Buffer} buffer - the whole file (or a truncated `moov`-bearing prefix).
 * @returns {object} structured media description
 */
export function parseIsoBmff(buffer) {
  const top = parseBoxes(buffer, 0, buffer.length);
  const ftyp = top.find((box) => box.type === 'ftyp');
  const moov = top.find((box) => box.type === 'moov');
  const mdat = top.find((box) => box.type === 'mdat');

  if (!ftyp && !moov) {
    throw new Error('not an ISO base media file: no ftyp or moov box found');
  }

  const result = {
    container: 'ISO Base Media (MP4/MOV family)',
    brand: undefined,
    compatibleBrands: [],
    durationSeconds: undefined,
    tracks: [],
    tags: {},
  };

  if (ftyp && ftyp.bodyEnd >= ftyp.bodyStart + 4) {
    result.brand = buffer.toString('latin1', ftyp.bodyStart, ftyp.bodyStart + 4);
    if (ftyp.bodyEnd >= ftyp.bodyStart + 8) {
      result.minorVersion = buffer.readUInt32BE(ftyp.bodyStart + 4);
    }
    const brands = [];
    for (let o = ftyp.bodyStart + 8; o + 4 <= ftyp.bodyEnd; o += 4) {
      brands.push(buffer.toString('latin1', o, o + 4));
    }
    result.compatibleBrands = brands;
    result.isQuickTime = result.brand === 'qt  ';
  }

  if (mdat) result.mediaDataBytes = mdat.size - mdat.headerSize;

  if (!moov) {
    result.note = 'moov atom not present in the inspected bytes (file may be truncated or faststart-disabled)';
    return result;
  }

  result.durationSeconds = movieDuration(buffer, moov);

  const mvhd = findBox(buffer, moov.bodyStart, moov.bodyEnd, 'mvhd');
  if (mvhd) {
    const header = parseHeaderBox(buffer, mvhd);
    result.createdIso = header.creationIso;
    result.modifiedIso = header.modificationIso;
    result.timescale = header.timescale;
  }

  // Track metadata.
  for (const trak of findBoxes(buffer, moov.bodyStart, moov.bodyEnd, 'trak')) {
    const track = {};
    const tkhd = findBox(buffer, trak.bodyStart, trak.bodyEnd, 'tkhd');
    if (tkhd) track.trackId = buffer.readUInt32BE(tkhd.bodyStart + 12);

    const mdia = findBox(buffer, trak.bodyStart, trak.bodyEnd, 'mdia');
    if (!mdia) continue;

    const hdlr = findBox(buffer, mdia.bodyStart, mdia.bodyEnd, 'hdlr');
    if (hdlr) Object.assign(track, parseHdlr(buffer, hdlr));

    const mdhd = findBox(buffer, mdia.bodyStart, mdia.bodyEnd, 'mdhd');
    if (mdhd) {
      const header = parseHeaderBox(buffer, mdhd);
      track.durationSeconds = header.durationSeconds;
      track.sampleRateTimescale = header.timescale;
      track.languageCode = buffer.readUInt16BE(mdhd.bodyStart + (header.version === 1 ? 28 : 20));
    }

    const stbl = resolvePath(buffer, mdia.bodyStart, mdia.bodyEnd, 'minf/stbl');
    if (stbl) {
      const stsd = findBox(buffer, stbl.bodyStart, stbl.bodyEnd, 'stsd');
      if (stsd) {
        const entries = parseStsd(buffer, stsd);
        track.codecs = entries.map((entry) => entry.format);
        const primary = entries[0];
        if (primary) {
          if (track.kind === 'video') {
            track.width = primary.width;
            track.height = primary.height;
            if (primary.avcProfile !== undefined) {
              track.avcProfile = primary.avcProfile;
              track.avcLevel = primary.avcLevel;
            }
            if (primary.codecFamily) track.codecFamily = primary.codecFamily;
          } else if (track.kind === 'audio') {
            track.channels = primary.channelCount;
            track.bitsPerSample = primary.sampleSize;
            track.audioSampleRate = primary.sampleRate;
            if (primary.objectType) track.audioObjectType = primary.objectType;
            if (primary.codecFamily) track.codecFamily = primary.codecFamily;
          }
        }
      }

      // Bitrate estimate from the sample-size table when present.
      const stsz = findBox(buffer, stbl.bodyStart, stbl.bodyEnd, 'stsz');
      const stts = findBox(buffer, stbl.bodyStart, stbl.bodyEnd, 'stts');
      if (stsz && stts && track.durationSeconds > 0) {
        const sampleSize = buffer.readUInt32BE(stsz.bodyStart + 4);
        const sampleCount = buffer.readUInt32BE(stsz.bodyStart + 8);
        let totalBytes = 0;
        if (sampleSize !== 0) {
          totalBytes = sampleSize * sampleCount;
        } else {
          for (let i = 0, o = stsz.bodyStart + 12; i < sampleCount && o + 4 <= stsz.bodyEnd; i += 1, o += 4) {
            totalBytes += buffer.readUInt32BE(o);
          }
        }
        if (totalBytes > 0) track.bitrateKbps = Math.round((totalBytes * 8) / track.durationSeconds / 1000);
      }
    }

    result.tracks.push(track);
  }

  const videoTrack = result.tracks.find((track) => track.kind === 'video');
  const audioTrack = result.tracks.find((track) => track.kind === 'audio');
  if (videoTrack) {
    result.video = {
      codec: videoTrack.codecs?.[0],
      width: videoTrack.width,
      height: videoTrack.height,
      bitrateKbps: videoTrack.bitrateKbps,
    };
  }
  if (audioTrack) {
    result.audio = {
      codec: audioTrack.codecs?.[0],
      channels: audioTrack.channels,
      sampleRate: audioTrack.audioSampleRate,
      bitrateKbps: audioTrack.bitrateKbps,
    };
  }

  // Metadata: modern `moov/udta/meta/ilst`, legacy `moov/udta` text atoms.
  const udta = findBox(buffer, moov.bodyStart, moov.bodyEnd, 'udta');
  if (udta) {
    const meta = findBox(buffer, udta.bodyStart, udta.bodyEnd, 'meta');
    if (meta) {
      const range = metaChildrenRange(buffer, meta);
      const ilst = findBox(buffer, range.start, range.end, 'ilst');
      if (ilst) {
        const keysBox = findBox(buffer, range.start, range.end, 'keys');
        if (keysBox) {
          // QuickTime mdta layout: numeric indices resolved through `keys`.
          Object.assign(result.tags, parseMdtaIlst(buffer, ilst, parseKeys(buffer, keysBox)));
        } else {
          for (const [atom, value] of Object.entries(parseIlst(buffer, ilst))) {
            result.tags[TAG_NAMES[atom] ?? atom] = value;
          }
        }
      }
    }
    // QuickTime-style `©nam` atoms directly under udta. Only atoms with the
    // `©` (0xA9) or `-` prefix are real tags; anything else is a structured
    // box (e.g. nested `meta`) and must not be read as text.
    for (const child of parseBoxes(buffer, udta.bodyStart, udta.bodyEnd)) {
      const isTextAtom = /^[\xa9-][A-Za-z0-9 ]{3}$/.test(child.type);
      if (!isTextAtom) continue;
      const name = TAG_NAMES[child.type];
      if (!name || result.tags[name] !== undefined) continue;
      const length = buffer.readUInt16BE(child.bodyStart);
      if (length > 0 && child.bodyStart + 4 + length <= child.bodyEnd) {
        result.tags[name] = buffer
          .toString('utf8', child.bodyStart + 4, child.bodyStart + 4 + length);
      }
    }
  }

  return result;
}
