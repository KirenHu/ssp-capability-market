/**
 * SSP Service Adapter for ssp-cap-academic-literature-federated-search
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { berkasCacheBawaan, bolehDiCache, buatCache, kunciCache } from './core/lib/cache.js';
import { cariKonverter, periksaPdf, tautanAman } from './core/lib/fulltext.js';
import {
  cariSumber,
  dedup,
  ID_SUMBER,
  normDoi,
  resolusiKarya,
  ringkasKarya,
  ringkasOA,
  runtuhkanJudul,
  searchSource,
} from './core/lib/sources.js';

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

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('academic_literature_search', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = input.action || 'cache_stats';
      const cacheDir = sandbox.resolve('paper-search-cache', { mustExist: false });
      const pdfDir = sandbox.resolve('paper-search-pdf', { mustExist: false });
      const cache = buatCache({ berkas: berkasCacheBawaan(cacheDir) });

      if (action === 'cache_stats') {
        const st = cache.status();
        return {
          ok: true,
          action: 'cache_stats',
          cache_hit: false,
          source_errors: [],
          data: {
            cache_file: sandbox.toRelative(st.berkas),
            pdf_dir: sandbox.toRelative(pdfDir),
            exists: st.ada,
            bytes: st.byte,
            entries: st.jumlah,
            valid_entries: st.jumlahSah,
            supported_sources: ID_SUMBER,
          },
          prompt_injection_flags: [],
        };
      }

      if (action === 'verify_oa_pdf') {
        const result = {
          converter: cariKonverter() ? 'available' : 'unavailable_optional',
        };
        if (typeof input.url === 'string' && input.url.trim() !== '') {
          const check = tautanAman(input.url);
          result.url_safe = check.aman;
          result.url_reason = check.alasan ?? null;
        }
        if (typeof input.pdf_path === 'string' && input.pdf_path.trim() !== '' && input.pdf_path.trim() !== '.') {
          const pdfAbs = sandbox.resolve(input.pdf_path, { mustExist: true });
          sandbox.assertNoSymlinkEscape(pdfAbs);
          const check = periksaPdf(pdfAbs);
          result.pdf_valid = check.ok;
          result.pdf_bytes = check.byte ?? null;
          result.pdf_reason = check.alasan ?? null;
        }
        const ok = (result.url_safe !== false) && (result.pdf_valid !== false);
        return {
          ok,
          action,
          cache_hit: false,
          source_errors: [],
          data: result,
          prompt_injection_flags: [],
        };
      }

      const email = input.email ?? process.env.CONTACT_EMAIL ?? process.env.OPENALEX_EMAIL ?? null;
      const apiKey = input.api_key ?? process.env.SEMANTIC_SCHOLAR_API_KEY ?? null;
      const endpointOverrides = input.endpoint_overrides && typeof input.endpoint_overrides === 'object' ? input.endpoint_overrides : null;

      if (action === 'resolve_work') {
        const rawId = String(input.doi_or_id ?? '').trim();
        if (!rawId) {
          const err = new Error('resolve_work 需要提供非空 doi_or_id');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }
        const normalizedDoi = normDoi(rawId);
        if (input.local_only === true) {
          return {
            ok: true,
            action,
            cache_hit: false,
            source_errors: [],
            data: {
              normalized_doi: normalizedDoi,
              collapsed_title: runtuhkanJudul(rawId),
            },
            prompt_injection_flags: [],
          };
        }
        const work = await resolusiKarya(rawId, { email, endpointOverrides });
        return {
          ok: true,
          action,
          cache_hit: false,
          source_errors: [],
          data: {
            normalized_doi: normalizedDoi,
            work: ringkasKarya(work),
            open_access: ringkasOA(work),
          },
          prompt_injection_flags: [],
        };
      }

      if (action === 'search') {
        const query = String(input.query ?? '').trim();
        if (!query) {
          const err = new Error('search 需要提供非空检索词 query');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }
        const sources = Array.isArray(input.sources) && input.sources.length > 0 ? input.sources : ['openalex', 'crossref'];
        const limit = Math.max(1, Math.min(50, Number(input.limit) || 10));
        const forceRefresh = input.force_refresh === true;

        const allPapers = [];
        const sourceErrors = [];
        let anyCacheHit = false;
        const perSourceStatus = [];

        for (const srcId of sources) {
          const meta = cariSumber(srcId);
          const key = kunciCache(srcId, query, { rows: limit });
          const cacheable = meta && bolehDiCache(meta);
          if (!forceRefresh && cacheable) {
            const hit = cache.ambil(key);
            if (hit) {
              anyCacheHit = true;
              allPapers.push(...hit.nilai);
              perSourceStatus.push({ source: srcId, cached: true, count: hit.nilai.length, error: null });
              continue;
            }
          }

          const res = await searchSource(srcId, query, {
            rows: limit,
            email,
            apiKey,
            endpointOverrides,
          });
          if (res.error) {
            sourceErrors.push({ source: srcId, error: res.error });
            perSourceStatus.push({ source: srcId, cached: false, count: 0, error: res.error });
          } else {
            if (cacheable) {
              cache.simpan(key, res.papers, { jumlah: res.papers.length });
            }
            allPapers.push(...res.papers);
            perSourceStatus.push({ source: srcId, cached: false, count: res.papers.length, error: null });
          }
        }

        const merged = dedup(allPapers);
        const promptFlags = [];
        for (const p of merged) {
          for (const field of ['title', 'abstract']) {
            if (typeof p[field] === 'string' && p[field]) {
              const scan = sandbox.sanitizeUntrustedText(p[field], { field: `paper.${field}` });
              if (scan.flagged) promptFlags.push(...scan.flags);
            }
          }
        }

        return {
          ok: sourceErrors.length < sources.length,
          action,
          cache_hit: anyCacheHit,
          source_errors: sourceErrors,
          data: {
            query,
            total_deduped: merged.length,
            per_source: perSourceStatus,
            papers: merged.slice(0, limit),
          },
          prompt_injection_flags: promptFlags,
        };
      }

      const err = new Error(`不支持的 action：${action}`);
      err.code = 'E_INVALID_INPUT';
      throw err;
    }),
  ];
}
