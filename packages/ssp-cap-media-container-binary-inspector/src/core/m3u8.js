/**
 * M3U / M3U8 playlist parser (plain M3U and HLS media/master playlists).
 *
 * Pure text parsing of a local playlist file. This module NEVER performs
 * network I/O: segment URIs in an HLS playlist are reported as references,
 * not fetched. Nothing here downloads, decrypts, concatenates, or transcodes.
 *
 * Supported:
 *   - `#EXTM3U` / `#EXTINF` plain extended M3U (local file lists)
 *   - `#EXT-X-STREAM-INF` master playlists (variant streams, bandwidth, codecs)
 *   - `#EXT-X-MEDIA` alternate renditions (audio/subtitle tracks)
 *   - `#EXT-X-KEY` encryption declaration (method/URI, never applied)
 *   - `#EXT-X-MAP` initialization segments
 *   - `#EXT-X-BYTERANGE`, `#EXT-X-DISCONTINUITY`, `#EXT-X-PROGRAM-DATE-TIME`
 *   - `#EXT-X-ENDLIST` / `#EXT-X-PLAYLIST-TYPE` (VOD vs live)
 */

/** Attribute-list parser for HLS tags: KEY=VALUE, values optionally quoted. */
function parseAttributeList(text) {
  const attributes = {};
  let index = 0;
  while (index < text.length) {
    // Skip separators and whitespace.
    while (index < text.length && (text[index] === ',' || text[index] === ' ')) index += 1;
    if (index >= text.length) break;

    const eq = text.indexOf('=', index);
    if (eq === -1) break;

    const key = text.slice(index, eq).trim();
    index = eq + 1;

    let value;
    if (text[index] === '"') {
      // Quoted-string: scan to the closing quote.
      const close = text.indexOf('"', index + 1);
      if (close === -1) {
        value = text.slice(index + 1);
        index = text.length;
      } else {
        value = text.slice(index + 1, close);
        index = close + 1;
      }
    } else {
      // Unquoted: runs to the next comma.
      const comma = text.indexOf(',', index);
      if (comma === -1) {
        value = text.slice(index);
        index = text.length;
      } else {
        value = text.slice(index, comma);
        index = comma;
      }
    }

    if (key) attributes[key] = value.trim();
  }
  return attributes;
}

/** Parse an `#EXTINF:<duration><optional attrs>,<title>` payload. */
function parseExtinf(payload) {
  const comma = payload.indexOf(',');
  const head = (comma === -1 ? payload : payload.slice(0, comma)).trim();
  const title = comma === -1 ? '' : payload.slice(comma + 1).trim();

  // Duration may carry trailing attributes after a comma in the head section.
  const durationText = head.split(',')[0].trim();
  const duration = Number.parseFloat(durationText);

  return {
    duration: Number.isFinite(duration) ? duration : undefined,
    title: title.length > 0 ? title : undefined,
  };
}

/** Parse a `#EXT-X-BYTERANGE:<length>[@<offset>]` payload. */
function parseByteRange(payload) {
  const [lengthText, offsetText] = payload.split('@');
  const length = Number.parseInt(lengthText, 10);
  const offset = offsetText === undefined ? undefined : Number.parseInt(offsetText, 10);
  return {
    length: Number.isFinite(length) ? length : undefined,
    offset: Number.isFinite(offset) ? offset : undefined,
  };
}

/** True when a URI points at a remote resource rather than a local path. */
function isRemoteUri(uri) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(uri) || uri.startsWith('//');
}

/** Human-readable HLS version origin. */
function describePlaylistKind(kind) {
  if (kind === 'master') return 'HLS master playlist (variant streams)';
  if (kind === 'media') return 'HLS media playlist (segment list)';
  return 'plain M3U playlist (file list)';
}

/**
 * Parse M3U/M3U8 text.
 * @param {Buffer|string} input - decoded playlist bytes
 * @returns {object} structured playlist description
 */
export function parseM3u8(input) {
  let raw = typeof input === 'string' ? input : input.toString('utf8');

  // Strip a UTF-8 BOM; Windows tools emit it constantly.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

  const lines = raw.split(/\r\n|\n|\r/);

  const segments = [];
  const unattributedUris = [];
  const variants = [];
  const renditions = [];
  const keys = [];
  const maps = [];
  let pendingExtinf;
  let pendingByteRange;
  let pendingDiscontinuity = false;
  let pendingProgramDateTime;
  let pendingStreamInf;
  let pendingKeyForSegment;
  let pendingMap;

  let isExtended = false;
  let targetDuration;
  let mediaSequence;
  let playlistType;
  let hasEndList = false;
  let version;
  let independentSegments = false;
  let startOffset;
  let iFrameStreamInf;
  // True once any `#EXT-X-` tag is seen, which is the HLS namespace marker.
  let sawHlsTag = false;

  const unknownTags = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (!line.startsWith('#')) {
      // A URI line. In a master playlist it belongs to the last STREAM-INF.
      if (pendingStreamInf) {
        variants.push({
          uri: line,
          remote: isRemoteUri(line),
          bandwidth: pendingStreamInf.BANDWIDTH ? Number.parseInt(pendingStreamInf.BANDWIDTH, 10) : undefined,
          averageBandwidth: pendingStreamInf['AVERAGE-BANDWIDTH']
            ? Number.parseInt(pendingStreamInf['AVERAGE-BANDWIDTH'], 10)
            : undefined,
          resolution: pendingStreamInf.RESOLUTION,
          codecs: pendingStreamInf.CODECS,
          frameRate: pendingStreamInf['FRAME-RATE'] ? Number.parseFloat(pendingStreamInf['FRAME-RATE']) : undefined,
          audioGroup: pendingStreamInf.AUDIO,
          subtitleGroup: pendingStreamInf.SUBTITLES,
          name: pendingStreamInf.NAME,
        });
        pendingStreamInf = undefined;
        continue;
      }

      if (iFrameStreamInf) {
        // Reached only if an I-FRAME-STREAM-INF lacked a URI attribute, which is
        // invalid. Consume the line as that stream's URI rather than dropping it.
        variants.push({
          uri: line,
          remote: isRemoteUri(line),
          bandwidth: iFrameStreamInf.BANDWIDTH ? Number.parseInt(iFrameStreamInf.BANDWIDTH, 10) : undefined,
          resolution: iFrameStreamInf.RESOLUTION,
          codecs: iFrameStreamInf.CODECS,
          iframeOnly: true,
        });
        iFrameStreamInf = undefined;
        continue;
      }

      if (pendingExtinf !== undefined) {
        // An #EXTINF was open, so this is unambiguously a media segment.
        segments.push({
          uri: line,
          remote: isRemoteUri(line),
          duration: pendingExtinf.duration,
          title: pendingExtinf.title,
          byteRange: pendingByteRange,
          discontinuity: pendingDiscontinuity || undefined,
          programDateTime: pendingProgramDateTime,
          key: pendingKeyForSegment,
          initSegment: pendingMap,
        });
        pendingExtinf = undefined;
        pendingByteRange = undefined;
        pendingDiscontinuity = false;
        pendingProgramDateTime = undefined;
        pendingKeyForSegment = undefined;
      } else {
        // A bare URI with no open #EXTINF. In a media playlist this is still a
        // segment; in a master playlist it is an additional variant stream.
        // The kind is unknown until the whole file is read, so buffer it and
        // resolve once the kind is decided.
        unattributedUris.push({
          uri: line,
          remote: isRemoteUri(line),
          byteRange: pendingByteRange,
          discontinuity: pendingDiscontinuity || undefined,
          programDateTime: pendingProgramDateTime,
          key: pendingKeyForSegment,
          initSegment: pendingMap,
        });
        pendingByteRange = undefined;
        pendingDiscontinuity = false;
        pendingProgramDateTime = undefined;
        pendingKeyForSegment = undefined;
      }
      continue;
    }

    if (line === '#EXTM3U') {
      isExtended = true;
      continue;
    }

    const colon = line.indexOf(':');
    const tag = colon === -1 ? line : line.slice(0, colon);
    const payload = colon === -1 ? '' : line.slice(colon + 1);
    if (tag.startsWith('#EXT-X-')) sawHlsTag = true;

    switch (tag) {
      case '#EXTINF': {
        pendingExtinf = parseExtinf(payload);
        break;
      }
      case '#EXT-X-TARGETDURATION': {
        const value = Number.parseFloat(payload);
        if (Number.isFinite(value)) targetDuration = value;
        break;
      }
      case '#EXT-X-MEDIA-SEQUENCE': {
        const value = Number.parseInt(payload, 10);
        if (Number.isFinite(value)) mediaSequence = value;
        break;
      }
      case '#EXT-X-PLAYLIST-TYPE': {
        playlistType = payload.trim();
        break;
      }
      case '#EXT-X-ENDLIST': {
        hasEndList = true;
        break;
      }
      case '#EXT-X-VERSION': {
        const value = Number.parseInt(payload, 10);
        if (Number.isFinite(value)) version = value;
        break;
      }
      case '#EXT-X-INDEPENDENT-SEGMENTS': {
        independentSegments = true;
        break;
      }
      case '#EXT-X-START': {
        const attrs = parseAttributeList(payload);
        if (attrs['TIME-OFFSET'] !== undefined) {
          const value = Number.parseFloat(attrs['TIME-OFFSET']);
          if (Number.isFinite(value)) startOffset = value;
        }
        break;
      }
      case '#EXT-X-STREAM-INF': {
        // A STREAM-INF applies to the URI on the next non-tag line, so it can
        // only be buffered when nothing else is pending.
        pendingStreamInf = parseAttributeList(payload);
        break;
      }
      case '#EXT-X-I-FRAME-STREAM-INF': {
        const attrs = parseAttributeList(payload);
        if (attrs.URI) {
          variants.push({
            uri: attrs.URI,
            remote: isRemoteUri(attrs.URI),
            bandwidth: attrs.BANDWIDTH ? Number.parseInt(attrs.BANDWIDTH, 10) : undefined,
            resolution: attrs.RESOLUTION,
            codecs: attrs.CODECS,
            iframeOnly: true,
          });
          // This tag is self-contained: its URI lives in the tag, so the next
          // line is NOT its URI. Never buffer it — otherwise the following
          // line would be wrongly absorbed.
          iFrameStreamInf = undefined;
        } else {
          // Missing URI is malformed, but tolerate it by binding the next line.
          iFrameStreamInf = attrs;
        }
        break;
      }
      case '#EXT-X-MEDIA': {
        const attrs = parseAttributeList(payload);
        renditions.push({
          type: attrs.TYPE,
          groupId: attrs['GROUP-ID'],
          name: attrs.NAME,
          language: attrs.LANGUAGE,
          isDefault: attrs.DEFAULT === 'YES' || undefined,
          autoselect: attrs.AUTOSELECT === 'YES' || undefined,
          channels: attrs.CHANNELS,
          uri: attrs.URI,
          remote: attrs.URI ? isRemoteUri(attrs.URI) : undefined,
        });
        break;
      }
      case '#EXT-X-KEY': {
        const attrs = parseAttributeList(payload);
        const key = {
          method: attrs.METHOD,
          uri: attrs.URI,
          remote: attrs.URI ? isRemoteUri(attrs.URI) : undefined,
          keyFormat: attrs.KEYFORMAT,
          iv: attrs.IV,
        };
        keys.push(key);
        // METHOD=NONE clears encryption for subsequent segments.
        pendingKeyForSegment = attrs.METHOD === 'NONE' ? undefined : key;
        break;
      }
      case '#EXT-X-MAP': {
        const attrs = parseAttributeList(payload);
        const map = {
          uri: attrs.URI,
          remote: attrs.URI ? isRemoteUri(attrs.URI) : undefined,
          byteRange: attrs.BYTERANGE,
        };
        maps.push(map);
        pendingMap = map;
        break;
      }
      case '#EXT-X-BYTERANGE': {
        pendingByteRange = parseByteRange(payload);
        break;
      }
      case '#EXT-X-DISCONTINUITY': {
        pendingDiscontinuity = true;
        break;
      }
      case '#EXT-X-PROGRAM-DATE-TIME': {
        pendingProgramDateTime = payload.trim();
        break;
      }
      case '#EXT-X-DISCONTINUITY-SEQUENCE':
      case '#EXT-X-ALLOW-CACHE':
      case '#EXT-X-I-FRAMES-ONLY':
      case '#EXT-X-SESSION-DATA':
      case '#EXT-X-SESSION-KEY':
      case '#EXT-X-SERVER-CONTROL':
      case '#EXT-X-PART-INF':
      case '#EXT-X-PRELOAD-HINT':
      case '#EXT-X-RENDITION-REPORT':
      case '#EXT-X-SKIP':
      case '#EXT-X-DATERANGE':
      case '#EXT-X-GAP':
      case '#EXT-X-BITRATE':
        // Recognized but not structurally reported; do not flag as unknown.
        break;
      default: {
        // `#EXT-X-...` and `#EXT...` are tags; `#` alone is a comment.
        if (tag.startsWith('#EXT')) {
          unknownTags.set(tag, (unknownTags.get(tag) ?? 0) + 1);
        }
        break;
      }
    }
  }

  // HLS is signalled by the `#EXT-X-` namespace. A file using it is a Master or
  // Media Playlist. Plain extended M3U (only `#EXTINF`, no HLS tags) is a file
  // list. A bare `#EXTINF` list with no `#EXTM3U` header is treated as a Media
  // Playlist, since only HLS requires EXTINF on every segment. A file with no
  // discernible structure is reported as plain rather than guessed to be HLS.
  const hasMediaEvidence = segments.length > 0 || targetDuration !== undefined || hasEndList;
  const kind = variants.length > 0
    ? 'master'
    : (sawHlsTag && (hasMediaEvidence || isExtended))
      ? 'media'
      : (hasMediaEvidence && !isExtended && segments.length > 0)
        ? 'media'
        : 'plain';

  // Resolve bare URIs now that the playlist kind is known. In a master
  // playlist they are additional variant streams; anywhere else they are
  // ordinary media segments.
  for (const entry of unattributedUris) {
    if (kind === 'master') {
      variants.push({
        uri: entry.uri,
        remote: entry.remote,
        bandwidth: undefined,
        averageBandwidth: undefined,
        resolution: undefined,
        codecs: undefined,
        frameRate: undefined,
        audioGroup: undefined,
        subtitleGroup: undefined,
        name: undefined,
      });
    } else {
      segments.push({ ...entry, duration: undefined, title: undefined });
    }
  }

  const knownDurations = segments
    .map((s) => s.duration)
    .filter((d) => typeof d === 'number' && Number.isFinite(d));
  const totalDuration = knownDurations.length > 0
    ? knownDurations.reduce((sum, d) => sum + d, 0)
    : undefined;
  const missingDurations = segments.filter((s) => typeof s.duration !== 'number').length;

  const encrypted = keys.filter((k) => k.method && k.method !== 'NONE');

  return {
    kind,
    kindLabel: describePlaylistKind(kind),
    isExtended,
    version,
    targetDuration,
    mediaSequence,
    playlistType,
    hasEndList,
    live: kind === 'media' ? !hasEndList : undefined,
    independentSegments: independentSegments || undefined,
    startOffset,
    segmentCount: segments.length,
    variantCount: variants.length,
    renditionCount: renditions.length,
    totalDurationSeconds: totalDuration,
    missingDurations: missingDurations > 0 ? missingDurations : undefined,
    encrypted: encrypted.length > 0,
    encryptionMethods: encrypted.length > 0
      ? [...new Set(encrypted.map((k) => k.method))]
      : undefined,
    usesByteRanges: segments.some((s) => s.byteRange) || undefined,
    discontinuityCount: segments.filter((s) => s.discontinuity).length || undefined,
    remoteReferences: [...segments, ...variants].filter((entry) => entry.remote).length,
    segments,
    variants,
    renditions: renditions.length > 0 ? renditions : undefined,
    keys: keys.length > 0 ? keys : undefined,
    initializationSegments: maps.length > 0 ? maps : undefined,
    unknownTags: unknownTags.size > 0 ? Object.fromEntries(unknownTags) : undefined,
  };
}

/** Quick magic sniff: is this text plausibly an M3U/M3U8 playlist? */
export function looksLikeM3u8(buffer) {
  if (buffer.length === 0) return false;
  // Decode only the head; playlists are text.
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf8');
  const trimmed = head.charCodeAt(0) === 0xfeff ? head.slice(1) : head;

  // Reject anything with NUL bytes in the head — that means binary, not text.
  if (trimmed.includes('\u0000')) return false;

  const firstMeaningful = trimmed
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (firstMeaningful === undefined) return false;
  if (firstMeaningful === '#EXTM3U') return true;

  // Tolerate playlists missing the header: require an HLS/EXT tag or a URI line
  // alongside an #EXTINF, which is what plain M3U files look like.
  if (/^#EXT-X-/.test(firstMeaningful) || /^#EXTINF:/.test(firstMeaningful)) return true;
  return false;
}
