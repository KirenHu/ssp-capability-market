/**
 * SSP Service Adapter for ssp-cap-legacy-cjk-encoding-guardian
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { DEFAULT_SUPPORTED_ENCODINGS, detectBom, rankCandidates } from './core/encoding.js';
import { DecodeError, decodeForOpen, encodeForSave } from './core/encoding-state.js';
import { writeBytesAtomic } from './core/byte-writer.js';
import { countOccurrences, replaceMatches } from './core/line-edit.js';
import { toLF } from './core/line-endings.js';
import { diffForResult } from './core/diff-hunks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function formatLineEndingLabel(ending) {
  if (ending === '\r\n') return 'CRLF';
  if (ending === '\r') return 'CR';
  return 'LF';
}

function assertNotBinary(bytes, displayPath) {
  const bom = detectBom(bytes);
  // UTF-16 / UTF-32 legitimately contain 0x00 bytes
  if (bom && (bom.encoding.startsWith('utf16') || bom.encoding.startsWith('utf32'))) {
    return;
  }
  const sampleLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0x00) {
      throw new DecodeError(
        `[E_NOT_TEXT] ${displayPath} contains NUL (0x00) binary bytes and cannot be processed as text.`,
        'E_NOT_TEXT'
      );
    }
  }
}

function formatDiffHunks(displayPath, beforeLF, afterLF) {
  const res = diffForResult({}, displayPath, beforeLF, afterLF);
  const diffs = res.diffs || [];
  if (diffs.length === 0) return '';
  return diffs.map((h) => {
    const oldLines = h.oldText ? h.oldText.split('\n').map((l) => `-${l}`).join('\n') : '';
    const newLines = h.newText ? h.newText.split('\n').map((l) => `+${l}`).join('\n') : '';
    const body = [oldLines, newLines].filter(Boolean).join('\n');
    return `@@ -${h.oldStartLine || 1} +${h.newStartLine || 1} @@\n${body}`;
  }).join('\n');
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('detect_and_read_encoded_file', async (args, { sandbox }) => {
      if (!args || typeof args.file_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: file_path');
      }
      const absPath = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(absPath);
      const st = fs.statSync(absPath);
      const displayPath = sandbox.toRelative(absPath);

      if (st.isDirectory()) {
        const entries = fs.readdirSync(absPath, { withFileTypes: true })
          .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
          .map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return {
          is_directory: true,
          path: displayPath,
          entries,
          encoding: 'none',
          has_bom: false,
          line_ending: 'NONE',
          candidates: [],
          text: '',
          prompt_injection_flags: [],
        };
      }

      const bytes = new Uint8Array(fs.readFileSync(absPath));
      assertNotBinary(bytes, displayPath);

      const allowlist = Array.isArray(args.allowlist) && args.allowlist.length > 0
        ? args.allowlist
        : DEFAULT_SUPPORTED_ENCODINGS;
      const decoded = await decodeForOpen(
        bytes,
        { autoGuessEncoding: true, supportedEncodings: allowlist },
        { encodingHint: args.encoding_override, displayPath }
      );
      const candidates = decoded.candidates?.length
        ? decoded.candidates
        : (await rankCandidates(bytes, allowlist)).candidates;

      const chk = sandbox.sanitizeUntrustedText(decoded.text, { field: displayPath });
      return {
        path: displayPath,
        encoding: decoded.encoding,
        decided_by: decoded.decided,
        has_bom: decoded.hasBOM,
        line_ending: formatLineEndingLabel(decoded.lineEnding),
        candidates: candidates.map((c) => ({ encoding: c.encoding, score: c.score })),
        text: decoded.text,
        prompt_injection_flags: chk.flags,
      };
    }),

    mkTool('edit_file_preserving_encoding', async (args, { sandbox }) => {
      if (!args || typeof args.file_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: file_path');
      }
      if (typeof args.target !== 'string' || args.target.length === 0) {
        throw new Error('Missing required non-empty string parameter: target');
      }
      if (typeof args.replacement !== 'string') {
        throw new Error('Missing required string parameter: replacement');
      }

      const absPath = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(absPath);
      const displayPath = sandbox.toRelative(absPath);
      const bytes = new Uint8Array(fs.readFileSync(absPath));
      assertNotBinary(bytes, displayPath);

      const decoded = await decodeForOpen(
        bytes,
        { autoGuessEncoding: true, supportedEncodings: DEFAULT_SUPPORTED_ENCODINGS },
        { encodingHint: args.encoding_override, displayPath }
      );

      const beforeLF = toLF(decoded.text);
      const targetLF = toLF(args.target);
      const replacementLF = toLF(args.replacement);
      const occurrences = countOccurrences(beforeLF, targetLF);
      if (occurrences === 0) {
        throw new Error(`Target string not found in ${displayPath}`);
      }
      const replaceAll = Boolean(args.replace_all);
      if (!replaceAll && occurrences > 1) {
        throw new Error(`Target string occurs ${occurrences} times in ${displayPath}; pass replace_all: true or provide a more specific target.`);
      }

      const { text: afterLF, replaced } = replaceMatches(beforeLF, targetLF, replacementLF, replaceAll);
      const state = {
        encoding: decoded.encoding,
        hasBOM: decoded.hasBOM,
        lineEnding: decoded.lineEnding,
      };
      // Fail-closed round-trip encoding verification (throws UnmappableError on lossy substitution!)
      const encoded = encodeForSave(afterLF, state, { normalizeToUtf8: false });
      await writeBytesAtomic(absPath, encoded.bytes);

      const diffHunks = formatDiffHunks(displayPath, beforeLF, afterLF);
      return {
        path: displayPath,
        encoding: encoded.encoding,
        preserved_bom: encoded.hasBOM,
        preserved_ending: formatLineEndingLabel(decoded.lineEnding),
        replacements: replaced,
        bytes_written: encoded.bytes.length,
        diff_hunks: diffHunks,
      };
    }),
  ];
}
