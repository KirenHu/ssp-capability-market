import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  assertPublicUrl,
  fetchUrl,
  searchImages,
  sniffImage,
} from './core/skills/image-scout/scripts/image-scout.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateTargetUrl(rawUrl, allowLoopbackMock = false) {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch {
    const err = new Error(`Invalid URL: ${rawUrl}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const err = new Error(`Rejected non-HTTP(S) URL: ${rawUrl}`);
    err.code = 'E_SSRF_BLOCKED';
    throw err;
  }
  const host = u.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (isLoopback && allowLoopbackMock) {
    return u.toString();
  }
  try {
    assertPublicUrl(u.toString(), { allowPrivateHosts: false });
  } catch (e) {
    const err = new Error(`SSRF blocked non-public URL (${host}): ${e.message}`);
    err.code = 'E_SSRF_BLOCKED';
    throw err;
  }
  return u.toString();
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'open_license_image_scout',
      description: map.open_license_image_scout.description,
      inputSchema: map.open_license_image_scout.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedOut = null;
        if (typeof input.out_path === 'string' && input.out_path.length > 0) {
          const r = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: true });
          if (r !== sandbox.root) resolvedOut = r;
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { supported_sources: ['wikimedia', 'openverse'], ssrf_guard: true, sandbox_root_ready: true },
          };
        }

        const overrides = input.endpoint_overrides && typeof input.endpoint_overrides === 'object' ? input.endpoint_overrides : {};
        const allowLoopback = input.allow_loopback_mock === true;

        let data;
        if (action === 'search') {
          const query = String(input.query ?? '').trim();
          if (!query) {
            const err = new Error('query must be a non-empty string');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const source = input.source || 'wikimedia';
          const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 30);
          const endpointBase = overrides[source] || (source === 'openverse' ? process.env.OPENVERSE_API_BASE : process.env.WIKIMEDIA_API_BASE) || '';
          const allowPrivateForSearch = allowLoopback || (endpointBase && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(endpointBase));
          if (endpointBase) {
            validateTargetUrl(endpointBase, Boolean(allowPrivateForSearch));
          }
          const items = await searchImages(query, {
            source,
            limit,
            endpointBase: endpointBase || undefined,
            allowPrivateHosts: Boolean(allowPrivateForSearch),
            retries: 0,
            timeoutMs: 10000,
          });
          data = { source, query, count: items.length, items };
        } else if (action === 'download') {
          if (!input.image_url) {
            const err = new Error('image_url is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          if (!resolvedOut) {
            const err = new Error('out_path (non-root relative file inside --data) is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const safeUrl = validateTargetUrl(input.image_url, allowLoopback);
          const res = await fetchUrl(safeUrl, {
            allowPrivateHosts: allowLoopback,
            retries: 0,
            timeoutMs: 10000,
          });
          const sniffed = sniffImage(res.body);
          if (!sniffed) {
            const err = new Error(`Downloaded payload is not a valid image (magic header check failed; content-type=${res.headers['content-type'] || 'unknown'})`);
            err.code = 'E_INVALID_IMAGE';
            throw err;
          }
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          fs.writeFileSync(resolvedOut, res.body);
          data = {
            out_path: path.relative(sandbox.root, resolvedOut),
            bytes: res.body.length,
            mime: sniffed.mime,
            width: sniffed.width,
            height: sniffed.height,
          };
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
        return {
          ok: true,
          action,
          data,
          ...(pi.length > 0 ? { security_warnings: pi } : {}),
        };
      },
    },
  ];
}
