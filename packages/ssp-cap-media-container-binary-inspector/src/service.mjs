/**
 * SSP Service Adapter for ssp-cap-media-container-binary-inspector
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { inspectMediaFile } from './core/dispatch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function collectUntrustedStrings(obj, sandbox, flags, prefix = 'meta', depth = 0) {
  if (depth > 4 || obj === null || obj === undefined) return;
  if (typeof obj === 'string') {
    if (obj.length >= 6) {
      const res = sandbox.sanitizeUntrustedText(obj, { field: prefix });
      if (res.flagged) flags.push(...res.flags);
    }
    return;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < Math.min(obj.length, 50); i += 1) {
      collectUntrustedStrings(obj[i], sandbox, flags, `${prefix}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'tags' || k === 'segments' || k === 'variants' || k === 'title' || k === 'comment' || k === 'artist' || k === 'uri') {
        collectUntrustedStrings(v, sandbox, flags, `${prefix}.${k}`, depth + 1);
      }
    }
  }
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
    mkTool('inspect_media_container', async (args, { sandbox }) => {
      if (!args || typeof args.media_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: media_path');
      }
      const absPath = sandbox.resolve(args.media_path, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(absPath);
      const st = fs.statSync(absPath);

      if (st.isDirectory()) {
        const entries = fs.readdirSync(absPath).sort();
        return {
          container: 'directory',
          size_bytes: 0,
          extension_mismatch: false,
          summary: { headline: `directory (${entries.length} entries)`, entries },
          parsed: null,
          report: `Directory contains ${entries.length} entries.`,
          prompt_injection_flags: [],
        };
      }

      if (st.size === 0) {
        return {
          container: 'empty',
          size_bytes: 0,
          extension_mismatch: false,
          summary: { headline: 'empty file (0 bytes)' },
          parsed: null,
          error: 'file is empty (0 bytes)',
          report: `${sandbox.toRelative(absPath)}: empty file (0 bytes)`,
          prompt_injection_flags: [],
        };
      }

      const headBytes = args.head_bytes === undefined ? undefined : Number(args.head_bytes);
      const includeTags = args.include_tags !== false;

      let inspected;
      try {
        inspected = await inspectMediaFile(absPath, { headBytes, includeTags });
      } catch (err) {
        return {
          container: 'malformed',
          size_bytes: st.size,
          extension_mismatch: false,
          summary: { headline: 'malformed media header' },
          parsed: null,
          error: err instanceof Error ? err.message : String(err),
          report: `${sandbox.toRelative(absPath)}: ${err instanceof Error ? err.message : String(err)}`,
          prompt_injection_flags: [],
        };
      }

      const flags = [];
      collectUntrustedStrings(inspected.details, sandbox, flags);

      return {
        path: sandbox.toRelative(absPath),
        container: inspected.detectedFormat,
        size_bytes: inspected.fileSizeBytes,
        extension: inspected.extension,
        extension_mismatch: inspected.extensionMismatch,
        truncated_inspection: inspected.truncatedInspection,
        summary: {
          headline: inspected.summary,
          detected_format: inspected.detectedFormat,
          extension_mismatch: inspected.extensionMismatch,
        },
        parsed: inspected.details,
        report: inspected.report.replace(absPath, sandbox.toRelative(absPath)),
        prompt_injection_flags: flags,
      };
    }),
  ];
}
