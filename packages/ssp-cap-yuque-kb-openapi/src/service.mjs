import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { YuqueClient } from './core/dist/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateBaseUrl(raw) {
  const urlStr = String(raw || 'https://www.yuque.com/api/v2').trim();
  let u;
  try { u = new URL(urlStr); } catch {
    const err = new Error(`Invalid base_url: ${urlStr}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback)) {
    const err = new Error(`Rejected non-HTTPS non-loopback base_url: ${urlStr}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

function assertSafeNamespace(ns) {
  const s = String(ns ?? '').trim();
  if (!s || s.includes('..') || s.includes('\\') || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(s)) {
    const err = new Error(`Invalid Yuque namespace: ${s}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  return s;
}

function assertSafeSegment(val, label) {
  const s = String(val ?? '').trim();
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\') || !/^[A-Za-z0-9_.-]+$/.test(s)) {
    const err = new Error(`Invalid Yuque ${label}: ${s}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  return s;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'yuque_kb_ops',
      description: map.yuque_kb_ops.description,
      inputSchema: map.yuque_kb_ops.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        const baseUrl = validateBaseUrl(input.base_url || process.env.YUQUE_BASE_URL || 'https://www.yuque.com/api/v2');
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { configured: Boolean(process.env.YUQUE_TOKEN), base_url: baseUrl, sandbox_root_ready: true },
          };
        }

        const mutating = action === 'create_doc' || action === 'update_doc' || action === 'delete_doc';
        if (mutating && input.approved !== true) {
          const err = new Error(`Action '${action}' requires explicit approved: true`);
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        const client = new YuqueClient({
          token: process.env.YUQUE_TOKEN || '',
          baseUrl,
        });

        let data;
        if (action === 'get_user') {
          data = await client.getUser();
        } else if (action === 'list_repos') {
          const login = input.login ? assertSafeSegment(input.login, 'login') : (await client.getUser())?.data?.login;
          data = await client.listUserRepos(assertSafeSegment(login, 'login'));
        } else if (action === 'list_docs') {
          data = await client.listDocs(assertSafeNamespace(input.namespace));
        } else if (action === 'get_doc') {
          data = await client.getDoc(assertSafeNamespace(input.namespace), assertSafeSegment(input.slug, 'slug'));
        } else if (action === 'search') {
          if (!input.query || !String(input.query).trim()) {
            const err = new Error('query is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          data = await client.search(String(input.query), 'doc');
        } else if (action === 'create_doc') {
          data = await client.createDoc(assertSafeNamespace(input.namespace), {
            title: String(input.title || 'Untitled'),
            slug: input.slug ? assertSafeSegment(input.slug, 'slug') : undefined,
            body: String(input.body || ''),
            format: 'markdown',
          });
        } else if (action === 'update_doc') {
          data = await client.updateDoc(
            assertSafeNamespace(input.namespace),
            assertSafeSegment(input.slug, 'slug'),
            { title: input.title, body: input.body }
          );
        } else {
          const err = new Error(`Unsupported action: ${action}`);
          err.code = 'E_INVALID_INPUT';
          throw err;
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
