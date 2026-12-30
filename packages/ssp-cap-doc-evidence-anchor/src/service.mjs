/**
 * SSP Service Adapter for ssp-cap-doc-evidence-anchor
 * Binds manifest tool declarations to pure-JS DocAnchorRuntime + SHA-256 content-addressed store.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocAnchorError, DocAnchorRuntime } from './core/runtime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const SUPPORTED_EXTS = new Set(['.pdf', '.html', '.htm', '.xhtml', '.tex', '.latex', '.ltx', '.md', '.markdown', '.txt', '.text']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function createRuntime(dataDir, { maxPages = 200, maxAnchors = 500 } = {}) {
  return new DocAnchorRuntime({
    config: {
      root: path.join(dataDir, '.anchors'),
      workspaceRoot: dataDir,
      recordDir: 'records',
      maxBytes: 20 * 1024 * 1024,
      maxPages,
      maxChars: 2_000_000,
      maxAnchors,
      persist: true,
      pdf: { backend: 'builtin' },
    },
  });
}

function assertSnapshotBytesIntact(snapshotId, bytes) {
  const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  if (actual !== snapshotId) {
    throw new DocAnchorError(
      'STORE_ERROR',
      `snapshot ${snapshotId} failed its integrity check (bytes no longer hash to the recorded address); refusing to read it`
    );
  }
}

function listSandboxedDirectory(absDir, sandbox) {
  const entries = [];
  for (const item of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (item.name.startsWith('.')) continue;
    const full = path.join(absDir, item.name);
    sandbox.assertNoSymlinkEscape(full);
    if (item.isFile()) {
      const ext = path.extname(item.name).toLowerCase();
      entries.push({
        path: sandbox.toRelative(full),
        size_bytes: fs.statSync(full).size,
        supported: SUPPORTED_EXTS.has(ext),
      });
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));

  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      handler,
    };
  };

  return [
    mkTool('anchor_document', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.file_path !== 'string') {
        throw new Error('Missing required string parameter: file_path');
      }
      // Enforce tenant sandbox FIRST (catches ../../etc/passwd, /etc/passwd, symlinks)
      const absPath = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: true });
      const st = fs.statSync(absPath);
      if (st.isDirectory()) {
        const entries = listSandboxedDirectory(absPath, sandbox);
        return {
          snapshot_id: '',
          original_snapshot_id: '',
          text_snapshot_id: '',
          evidence_id: '',
          format: 'directory',
          page_count: 0,
          chars: 0,
          blocks: [],
          table_count: 0,
          injection_suspected: false,
          injection_warnings: [],
          parse_warnings: entries.length === 0
            ? ['Target path is an empty directory; provide a file_path (pdf/html/tex/md/txt) to anchor.']
            : [`Target path is a directory containing ${entries.length} file(s); pass a specific file_path to anchor.`],
          directory_entries: entries,
        };
      }

      const maxPages = args.max_pages === undefined ? 200 : Number(args.max_pages);
      if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 2000) {
        throw new Error('max_pages must be an integer between 1 and 2000');
      }
      const maxAnchors = args.max_anchors === undefined ? 500 : Number(args.max_anchors);
      if (!Number.isInteger(maxAnchors) || maxAnchors < 1 || maxAnchors > 500) {
        throw new Error('max_anchors must be an integer between 1 and 500');
      }
      const persist = args.persist === undefined ? true : Boolean(args.persist);

      const runtime = createRuntime(dataDir, { maxPages, maxAnchors });
      const relPath = sandbox.toRelative(absPath);
      const res = await runtime.anchor({
        path: relPath,
        mediaType: typeof args.media_type === 'string' && args.media_type.trim() ? args.media_type.trim() : undefined,
        maxAnchors,
        persist,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined,
      });

      const injectionWarnings = [];
      const parseWarnings = [];
      for (const w of res.warnings) {
        if (w.startsWith('prompt_injection_suspected:')) {
          injectionWarnings.push(w);
        } else {
          parseWarnings.push(w);
        }
      }

      // Cross-check extracted text with SSP sandbox prompt-injection rules too
      if (persist && res.textSnapshotId) {
        const view = await runtime.port().getSnapshot(res.textSnapshotId);
        if (view) {
          assertSnapshotBytesIntact(res.textSnapshotId, view.bytes);
          const check = sandbox.sanitizeUntrustedText(Buffer.from(view.bytes).toString('utf8'), {
            field: relPath,
            maxLength: 200_000,
          });
          if (check.flagged) {
            for (const f of check.flags) {
              const msg = `prompt_injection_suspected: ${f.rule} detected in untrusted document content`;
              if (!injectionWarnings.some((existing) => existing.includes(f.rule))) {
                injectionWarnings.push(msg);
              }
            }
          }
        }
      }

      return {
        snapshot_id: res.textSnapshotId,
        original_snapshot_id: res.snapshotId,
        text_snapshot_id: res.textSnapshotId,
        evidence_id: res.evidenceId,
        format: res.mediaType,
        page_count: res.pages,
        chars: res.chars,
        blocks: res.anchors,
        table_count: res.tableCount,
        injection_suspected: Boolean(res.injectionSuspected || injectionWarnings.length > 0),
        injection_warnings: injectionWarnings,
        parse_warnings: parseWarnings,
        ...(res.recordPath ? { record_path: sandbox.toRelative(res.recordPath) } : {}),
      };
    }),

    mkTool('locate_evidence_anchor', async (args, { dataDir }) => {
      if (!args || typeof args.snapshot_id !== 'string' || args.snapshot_id.trim() === '') {
        throw new Error('Missing required string parameter: snapshot_id');
      }
      const mode = args.mode ?? 'locate';
      if (mode !== 'locate' && mode !== 'tables') {
        throw new Error(`Unsupported mode: ${String(mode)} (expected "locate" or "tables")`);
      }

      const runtime = createRuntime(dataDir);
      const port = runtime.port();
      const refId = args.snapshot_id.trim();

      let evidence = undefined;
      let textSnapshotId = undefined;

      if (refId.startsWith('ev-')) {
        evidence = await port.getEvidence(refId);
        if (!evidence) {
          throw new DocAnchorError('EVIDENCE_UNKNOWN', `unknown evidence ${refId}`);
        }
      } else {
        textSnapshotId = refId;
        const allEvidence = await port.listEvidence();
        evidence = allEvidence.find((ev) => ev.snapshotIds.includes(refId));
      }

      if (mode === 'tables') {
        if (!evidence) {
          throw new DocAnchorError('EVIDENCE_UNKNOWN', `no evidence record found for snapshot ${refId}`);
        }
        const maxRows = args.max_rows === undefined ? 200 : Number(args.max_rows);
        const tblRes = await runtime.tables({ evidenceId: evidence.evidenceId, maxRows });
        return {
          snapshot_id: refId,
          evidence_id: evidence.evidenceId,
          mode: 'tables',
          matches: [],
          tables: tblRes.tables,
          warnings: tblRes.warnings,
        };
      }

      // Resolve textual snapshot ID if caller passed evidence_id
      if (!textSnapshotId && evidence) {
        for (const sid of evidence.snapshotIds) {
          const view = await port.getSnapshot(sid);
          if (view && view.snapshot.mediaType.startsWith('text/')) {
            textSnapshotId = sid;
            break;
          }
        }
        textSnapshotId ??= evidence.snapshotIds[0];
      }

      if (typeof args.query === 'string' && args.query.length > 0) {
        const hits = await runtime.locate({
          query: args.query,
          ...(evidence ? { evidenceId: evidence.evidenceId } : {}),
          ...(textSnapshotId ? { textSnapshotId } : {}),
          ignoreCase: args.ignore_case === true,
          maxResults: args.max_results === undefined ? 20 : Number(args.max_results),
        });
        return {
          snapshot_id: textSnapshotId ?? refId,
          ...(evidence ? { evidence_id: evidence.evidenceId } : {}),
          mode: 'locate',
          matches: hits,
          tables: [],
          warnings: [],
        };
      }

      // Anchor lookup or full snapshot verification (MUST verify SHA-256 integrity!)
      if (!textSnapshotId) {
        throw new DocAnchorError('EVIDENCE_UNKNOWN', `unknown snapshot ${refId}`);
      }
      const view = await port.getSnapshot(textSnapshotId);
      if (!view) {
        throw new DocAnchorError('EVIDENCE_UNKNOWN', `unknown snapshot ${textSnapshotId}`);
      }
      assertSnapshotBytesIntact(textSnapshotId, view.bytes);
      const fullText = Buffer.from(view.bytes).toString('utf8');

      const anchors = evidence ? evidence.anchors : [];
      const targetAnchorId = typeof args.anchor_id === 'string' && args.anchor_id.trim() !== ''
        ? args.anchor_id.trim()
        : null;

      const selected = targetAnchorId
        ? anchors.filter((a) => a.value === targetAnchorId || a.section === targetAnchorId || a.label === targetAnchorId)
        : anchors;

      const maxResults = Math.min(Math.max(Number(args.max_results ?? 20), 1), 200);
      const matches = selected.slice(0, maxResults).map((a) => {
        const start = a.charRange?.start ?? 0;
        const end = a.charRange?.end ?? fullText.length;
        return {
          anchor_id: a.value,
          kind: a.kind,
          ...(a.page === undefined ? {} : { page: a.page }),
          charStart: start,
          charEnd: end,
          quote: fullText.slice(start, end),
        };
      });

      return {
        snapshot_id: textSnapshotId,
        ...(evidence ? { evidence_id: evidence.evidenceId } : {}),
        mode: 'locate',
        matches,
        tables: [],
        warnings: [],
      };
    }),
  ];
}
