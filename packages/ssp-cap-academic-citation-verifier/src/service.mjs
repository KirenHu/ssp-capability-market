import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { parseBibtex } from './core/lib/bibtex.js';
import { exportCitation } from './core/lib/export.js';
import { ALLOWED_HOSTS } from './core/lib/http.js';
import { CiteVerifyRuntime, parseCitationToken } from './core/lib/runtime.js';
import { resolveGbt7714Version } from './core/lib/v2-gbt2025-preprint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function checkBibtexBraces(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') depth -= 1;
    if (depth < 0) return { balanced: false, diagnostic: 'Unexpected closing brace in BibTeX input' };
  }
  if (depth !== 0) {
    return { balanced: false, diagnostic: `Unclosed BibTeX braces (depth=${depth})` };
  }
  return { balanced: true, diagnostic: null };
}

function buildAllowedHosts(overrides) {
  const hosts = new Set(ALLOWED_HOSTS);
  if (overrides && typeof overrides === 'object') {
    for (const val of Object.values(overrides)) {
      if (typeof val === 'string' && val.trim()) {
        const u = new URL(val.trim());
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
          hosts.add(u.hostname);
        }
      }
    }
  }
  return [...hosts];
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'academic_citation_verify',
      description: map.academic_citation_verify.description,
      inputSchema: map.academic_citation_verify.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedBibPath = null;
        if (typeof input.bibtex_path === 'string' && input.bibtex_path.length > 0) {
          resolvedBibPath = sandbox.resolve(input.bibtex_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { cache_dir: 'cite-cache', ready: true },
          };
        }

        let bibText = typeof input.bibtex === 'string' ? input.bibtex : '';
        if (!bibText && resolvedBibPath && input.bibtex_path !== '.') {
          const abs = sandbox.resolve(input.bibtex_path, { mustExist: true, allowRoot: false });
          bibText = fs.readFileSync(abs, 'utf8');
        }

        if (action === 'parse_bibtex') {
          const braceCheck = checkBibtexBraces(bibText);
          const entries = parseBibtex(bibText);
          const pi = sanitizeUntrustedText(bibText);
          return {
            ok: true,
            action,
            data: {
              entries,
              count: entries.length,
              balanced: braceCheck.balanced,
              ...(braceCheck.diagnostic ? { diagnostics: [braceCheck.diagnostic] } : { diagnostics: [] }),
            },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'export_gbt7714') {
          const entries = bibText ? parseBibtex(bibText) : [];
          const rec = input.record || (entries[0] ? {
            title: entries[0].fields.title,
            authors: (entries[0].fields.author || '').split(/\s+and\s+/i).map((s) => s.trim()).filter(Boolean),
            year: entries[0].fields.year ? Number(entries[0].fields.year) : undefined,
            venue: entries[0].fields.journal || entries[0].fields.booktitle,
            volume: entries[0].fields.volume,
            issue: entries[0].fields.number,
            pages: entries[0].fields.pages,
            doi: entries[0].fields.doi,
          } : null);
          if (!rec) throw new Error('bibtex or record is required for export_gbt7714');
          const ver = resolveGbt7714Version(input.gbt_version);
          const formatted = exportCitation(rec, 'gbt7714-numeric');
          return { ok: true, action, data: { gbt7714_version: ver, formatted } };
        }

        if (action === 'verify_citation') {
          const cacheRoot = path.join(dataDir, 'cite-cache');
          fs.mkdirSync(cacheRoot, { recursive: true });
          const overrides = input.provider_overrides || null;
          const runtime = new CiteVerifyRuntime({
            config: {
              root: cacheRoot,
              timeoutMs: 10000,
              minIntervalMs: 0,
              retries: 0,
              maxRedirects: 2,
              cacheTtlMs: 3600_000,
              titleThreshold: 0.75,
              userAgent: 'ssp-cite-verify/1.0.0',
              mailto: process.env.CROSSREF_MAILTO || undefined,
              allowedHosts: buildAllowedHosts(overrides),
              providerOverrides: overrides,
            },
          });

          let verifyInput;
          if (bibText) {
            verifyInput = { bibtex: bibText };
          } else if (typeof input.citation === 'string' && input.citation.trim()) {
            verifyInput = parseCitationToken(input.citation);
          } else {
            throw new Error('citation or bibtex/bibtex_path is required for verify_citation');
          }
          if (input.expected_title) verifyInput.title = String(input.expected_title);
          if (Array.isArray(input.expected_authors)) verifyInput.authors = input.expected_authors;
          if (input.expected_year) verifyInput.year = Number(input.expected_year);

          const res = await runtime.verify(verifyInput, { fresh: Boolean(input.fresh) });
          return { ok: true, action, data: res };
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
