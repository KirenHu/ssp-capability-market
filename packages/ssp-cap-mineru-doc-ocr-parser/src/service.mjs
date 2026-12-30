/**
 * SSP Service Adapter for ssp-cap-mineru-doc-ocr-parser
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactManager } from './core/lib/artifacts.js';
import { DEFAULTS, SUPPORTED_EXTENSIONS } from './core/lib/config.js';
import {
  effectiveModelFor,
  MineruClient,
  MineruError,
  PRECISION_PAGE_LIMIT,
  resolveOptions,
} from './core/lib/mineru-client.js';
import { PageRangeError, parsePageRanges, planPageChunks } from './core/lib/page-ranges.js';
import { extractZip } from './core/lib/zip.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function redactSecret(text, secret) {
  const s = String(text ?? '');
  if (!secret || secret.length < 4) return s;
  return s.split(secret).join('[REDACTED]');
}

function rethrowRedacted(err, secret) {
  if (!secret) throw err;
  const cleanMsg = redactSecret(err instanceof Error ? err.message : String(err), secret);
  if (err instanceof Error) {
    err.message = cleanMsg;
    throw err;
  }
  throw new Error(cleanMsg);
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
    mkTool('mineru_document_parse', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = input.action || 'status';
      const artifactsRoot = sandbox.resolve('mineru-artifacts', { mustExist: false });
      const artifacts = new ArtifactManager({ rootDir: artifactsRoot, pluginVersion: manifest.version });

      if (action === 'status') {
        const runs = await artifacts.listRunDirs();
        return {
          ok: true,
          action: 'status',
          data: {
            artifact_root: sandbox.toRelative(artifactsRoot),
            existing_runs: runs.length,
            supported_extensions: [...SUPPORTED_EXTENSIONS],
            precision_token_configured: Boolean(input.api_token || process.env.MINERU_API_TOKEN),
          },
          prompt_injection_flags: [],
        };
      }

      if (action === 'parse_page_ranges') {
        const spec = String(input.page_ranges ?? '');
        try {
          const parsed = parsePageRanges(spec, { totalPages: input.total_pages });
          const chunks = planPageChunks(parsed.pages, PRECISION_PAGE_LIMIT);
          return {
            ok: true,
            action,
            data: {
              canonical: parsed.canonical,
              page_count: parsed.pages.length,
              pages: parsed.pages,
              chunks: chunks.map((c) => ({ index: c.index, spec: c.spec, start: c.start, end: c.end, count: c.pages.length })),
            },
            prompt_injection_flags: [],
          };
        } catch (err) {
          if (err instanceof PageRangeError) {
            throw new MineruError(err.message, 'MINERU_BAD_PAGE_RANGES');
          }
          throw err;
        }
      }

      if (action === 'extract_zip_artifacts') {
        if (typeof input.file_path !== 'string' || !input.file_path.trim()) {
          throw new MineruError('extract_zip_artifacts 需要提供沙箱内 file_path（.zip 路径）', 'MINERU_BAD_ARGS');
        }
        const zipAbs = sandbox.resolve(input.file_path, { mustExist: true });
        sandbox.assertNoSymlinkEscape(zipAbs);
        const run = await artifacts.createRun(path.basename(zipAbs, path.extname(zipAbs)));
        const extracted = await extractZip(zipAbs, run.dir, { maxTotalBytes: 256 << 20 });
        const mdFile = extracted.files.find((f) => f.name === 'full.md' || f.name.endsWith('/full.md'));
        const markdown = mdFile ? fs.readFileSync(mdFile.path, 'utf8') : '';
        const scan = sandbox.sanitizeUntrustedText(markdown, { field: 'mineru.full_md' });
        return {
          ok: true,
          action,
          data: {
            run_dir: sandbox.toRelative(run.dir),
            files: extracted.files.map((f) => ({ name: f.name, rel: sandbox.toRelative(f.path), bytes: f.bytes })),
            total_bytes: extracted.totalBytes,
            markdown_preview: markdown.slice(0, DEFAULTS.inlineMarkdownBytes),
          },
          prompt_injection_flags: scan.flagged ? scan.flags : [],
        };
      }

      const baseUrl = String(input.base_url || process.env.MINERU_API_BASE || DEFAULTS.apiBaseUrl);
      const token = input.api_token !== undefined ? String(input.api_token) : String(process.env.MINERU_API_TOKEN || '');
      const client = new MineruClient({
        baseUrl,
        token,
        userAgent: DEFAULTS.userAgent,
      });

      const cfg = {
        ...DEFAULTS,
        pollIntervalMs: input.poll_interval_ms ?? 100,
        pollJitterMs: input.poll_jitter_ms ?? 20,
        timeoutMs: input.timeout_ms ?? 30000,
      };
      const opts = resolveOptions(cfg, {
        modelVersion: input.model_version ?? 'pipeline',
        language: input.language ?? DEFAULTS.language,
        enableTable: input.enable_table ?? true,
        enableFormula: input.enable_formula ?? true,
        isOcr: input.is_ocr ?? false,
        pageRanges: input.page_ranges,
        timeoutMs: cfg.timeoutMs,
      });

      if (action === 'poll_batch') {
        const batchId = String(input.batch_id || '').trim();
        if (!batchId) throw new MineruError('poll_batch 需要提供 batch_id', 'MINERU_BAD_ARGS');
        client.resolveApi('precision');
        try {
          const outcome = await client.resumePrecisionBatch({ batchId, opts });
          const run = await artifacts.createRun(`batch_${batchId}`);
          const collected = await client.collectSingle({ outcome, destDir: run.dir, opts });
          const scan = sandbox.sanitizeUntrustedText(collected.markdownText || '', { field: 'mineru.markdown' });
          return {
            ok: true,
            action,
            data: {
              batch_id: batchId,
              state: outcome.state,
              run_dir: sandbox.toRelative(run.dir),
              files: (collected.files || []).map((f) => ({ name: f.name, rel: sandbox.toRelative(f.path), bytes: f.bytes })),
              markdown: collected.markdownText || '',
            },
            prompt_injection_flags: scan.flagged ? scan.flags : [],
          };
        } catch (err) {
          rethrowRedacted(err, token);
        }
      }

      if (action === 'parse_file') {
        if (typeof input.file_path !== 'string' || !input.file_path.trim()) {
          throw new MineruError('parse_file 需要提供沙箱内 file_path', 'MINERU_BAD_ARGS');
        }
        const fileAbs = sandbox.resolve(input.file_path, { mustExist: true });
        sandbox.assertNoSymlinkEscape(fileAbs);

        if (input.page_ranges !== undefined && String(input.page_ranges).trim() !== '') {
          try {
            parsePageRanges(String(input.page_ranges));
          } catch (err) {
            if (err instanceof PageRangeError) {
              throw new MineruError(err.message, 'MINERU_BAD_PAGE_RANGES');
            }
            throw err;
          }
        }

        const { api, effectiveMode } = client.resolveApi(input.mode ?? 'precision', 'auto');
        const { ext, size } = await client.checkLocalFile(fileAbs, api, 0);
        const eff = effectiveModelFor(ext, opts.modelVersion);
        opts.modelVersion = eff.modelVersion;

        try {
          const outcome = await client.submitAndWaitFile({
            filePath: fileAbs,
            fileName: path.basename(fileAbs),
            opts,
            api,
          });
          const run = await artifacts.createRun(path.basename(fileAbs, ext));
          const collected = await client.collectSingle({ outcome, destDir: run.dir, opts });
          const markdown = collected.markdownText || '';
          const scan = sandbox.sanitizeUntrustedText(markdown, { field: 'mineru.markdown' });
          return {
            ok: true,
            action,
            data: {
              mode: effectiveMode,
              model_version: opts.modelVersion,
              model_forced: eff.forced,
              source_bytes: size,
              batch_id: outcome.batchId ?? null,
              task_id: outcome.taskId ?? null,
              run_dir: sandbox.toRelative(run.dir),
              files: (collected.files || []).map((f) => ({ name: f.name, rel: sandbox.toRelative(f.path), bytes: f.bytes })),
              markdown,
            },
            prompt_injection_flags: scan.flagged ? scan.flags : [],
          };
        } catch (err) {
          rethrowRedacted(err, token);
        }
      }

      throw new MineruError(`不支持的 action：${action}`, 'MINERU_BAD_ARGS');
    }),
  ];
}
