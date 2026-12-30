/**
 * SSP Service Adapter for ssp-cap-lcsc-electronic-bom-sourcing-service
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { createLcscService, DEFAULT_CONFIG, parseBomCsvDetailed } from './core/data.js';
import { downloadLcscDatasheet } from './core/datasheet.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k) && k !== 'filename') {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function buildEndpoints(baseUrl) {
  if (!baseUrl) return undefined;
  const base = String(baseUrl).replace(/\/+$/, '');
  return {
    jlcSearchUrl: `${base}/api/search`,
    lcscProductUrl: `${base}/product-detail/`,
    easyedaProductUrl: `${base}/api/products/`,
    szlcscItemUrl: `${base}/item/`,
  };
}

function scanStrings(obj, sandbox, flags = []) {
  if (typeof obj === 'string') {
    const r = sandbox.sanitizeUntrustedText(obj, { field: 'lcsc_payload' });
    if (r.flagged) flags.push(...r.flags);
    return flags;
  }
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 100)) scanStrings(item, sandbox, flags);
  } else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) scanStrings(v, sandbox, flags);
  }
  return flags;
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
    mkTool('lcsc_bom_sourcing_audit', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      if (typeof input.filename === 'string' && (input.filename.includes('/') || input.filename.includes('\\') || input.filename.includes('..') || input.filename.includes('\0'))) {
        throw new SandboxError('E_SANDBOX_VIOLATION', `Unsafe datasheet filename: ${input.filename}`);
      }

      // Directory smoke check when bom_csv_path points to an empty directory (e.g. '.')
      if (typeof input.bom_csv_path === 'string' && input.bom_csv_path.trim() !== '') {
        const resolved = sandbox.resolve(input.bom_csv_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(resolved).isDirectory()) {
          const csvFiles = fs.readdirSync(resolved).filter((f) => f.toLowerCase().endsWith('.csv')).sort();
          if (csvFiles.length === 0 && !input.action) {
            return {
              ok: true,
              mode: 'directory_inspect',
              directory: sandbox.toRelative(resolved),
              bom_files: [],
              headless_defaults: {
                cnRender: DEFAULT_CONFIG.cnRender,
                datasheetChromeFallback: DEFAULT_CONFIG.datasheetChromeFallback,
              },
              prompt_injection_flags: [],
            };
          }
        }
      }

      const action = String(input.action || 'status').trim().toLowerCase();
      if (action === 'status') {
        return {
          ok: true,
          mode: 'local_status',
          headless_defaults: {
            cnRender: DEFAULT_CONFIG.cnRender,
            datasheetChromeFallback: DEFAULT_CONFIG.datasheetChromeFallback,
          },
          prompt_injection_flags: [],
        };
      }

      const endpoints = buildEndpoints(input.base_url);
      const service = createLcscService({
        cnRender: false,
        datasheetChromeFallback: false,
        retries: input.retries ?? 0,
        timeoutMs: input.timeout_ms ?? 5000,
        ...(endpoints ? { endpoints } : {}),
      });

      if (action === 'parse_bom') {
        let csvText = typeof input.bom_csv === 'string' ? input.bom_csv : '';
        if (!csvText && typeof input.bom_csv_path === 'string') {
          const abs = sandbox.resolve(input.bom_csv_path, { mustExist: true, allowRoot: false });
          sandbox.assertNoSymlinkEscape(abs);
          csvText = fs.readFileSync(abs, 'utf8');
        }
        const parsed = parseBomCsvDetailed(csvText);
        const flags = scanStrings(parsed, sandbox);
        return { ok: true, action, ...parsed, prompt_injection_flags: flags };
      }

      if (action === 'search') {
        const res = await service.search(String(input.query || ''), input.limit ?? 10);
        const flags = scanStrings(res, sandbox);
        return { ok: true, action, ...res, prompt_injection_flags: flags };
      }

      if (action === 'part') {
        const res = await service.part(String(input.lcsc_code || ''), { includeCny: false });
        const flags = scanStrings(res, sandbox);
        return { ok: true, action, part: res, prompt_injection_flags: flags };
      }

      if (action === 'bom_check') {
        let bomInput = input.items;
        if (!bomInput) {
          let csvText = typeof input.bom_csv === 'string' ? input.bom_csv : '';
          if (!csvText && typeof input.bom_csv_path === 'string') {
            const abs = sandbox.resolve(input.bom_csv_path, { mustExist: true, allowRoot: false });
            sandbox.assertNoSymlinkEscape(abs);
            csvText = fs.readFileSync(abs, 'utf8');
          }
          bomInput = csvText;
        }
        const res = await service.checkBom(bomInput, {
          boards: input.boards_count ?? 1,
          includeCny: false,
        });
        const flags = scanStrings(res, sandbox);
        return { ok: true, action, ...res, prompt_injection_flags: flags };
      }

      if (action === 'download_datasheet') {
        const destRel = input.dest_dir ? String(input.dest_dir) : 'datasheets';
        // Explicitly validate destRel inside sandbox BEFORE calling downloader
        sandbox.resolve(destRel, { mustExist: false, allowRoot: true });
        const res = await downloadLcscDatasheet(
          {
            lcsc: String(input.lcsc_code || ''),
            out_dir: destRel,
            filename: input.filename,
            overwrite: input.overwrite === true,
            domestic_fallback: false,
          },
          {
            service,
            dataDir,
            domesticFallback: false,
            timeoutMs: input.timeout_ms ?? 5000,
          }
        );
        if (typeof res.file_path === 'string') {
          res.file_path = sandbox.toRelative(res.file_path);
        }
        if (typeof res.out_dir === 'string' && res.out_dir) {
          res.out_dir = sandbox.toRelative(res.out_dir);
        }
        return { ok: res.status === 'downloaded' || res.status === 'already-exists', action, ...res, prompt_injection_flags: [] };
      }

      throw new Error(`Unsupported action: ${action}`);
    }),
  ];
}
