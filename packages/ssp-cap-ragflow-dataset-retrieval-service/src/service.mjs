import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { call, listDocuments, readKey, uploadDocument } from './core/ragflow-api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateBaseUrl(raw) {
  const v = String(raw ?? 'http://127.0.0.1:9380').trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid RAGFlow base_url: ${v}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) RAGFlow URL: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return v;
}

function validateDatasetId(raw) {
  const id = String(raw ?? '').trim();
  if (!id || id.includes('..') || id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw Object.assign(new Error(`Invalid dataset_id: traversal characters are forbidden`), { code: 'E_INVALID_INPUT' });
  }
  return id;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];
  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const baseUrl = validateBaseUrl(input.base_url || process.env.RAGFLOW_BASE_URL || 'http://127.0.0.1:9380');
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.RAGFLOW_API_KEY),
              base_url: baseUrl,
              sandbox_root_ready: true,
            },
          };
        }

        const key = await readKey(null, 'RAGFLOW_API_KEY');
        const config = { baseUrl };

        let data;
        if (action === 'list_datasets') {
          data = await call(config, key, '/api/v1/datasets', { method: 'GET' });
        } else if (action === 'list_documents') {
          const datasetId = validateDatasetId(input.dataset_id);
          data = await listDocuments({ config, key, datasetId });
        } else if (action === 'retrieve') {
          const query = String(input.query ?? '').trim();
          if (!query) throw Object.assign(new Error('Retrieval query must be a non-empty string'), { code: 'E_INVALID_INPUT' });
          const datasetId = input.dataset_id ? validateDatasetId(input.dataset_id) : null;
          const topK = Math.min(Math.max(Number(input.top_k) || 5, 1), 50);
          data = await call(config, key, '/api/v1/retrieval', {
            method: 'POST',
            body: JSON.stringify({
              question: query,
              ...(datasetId ? { dataset_ids: [datasetId] } : {}),
              top_k: topK,
              page_size: topK,
            }),
          });
        } else if (action === 'push_doc') {
          const datasetId = validateDatasetId(input.dataset_id);
          const filename = String(input.title || 'document.txt').replace(/[^a-zA-Z0-9._-]/g, '_');
          const content = String(input.content ?? '');
          data = await uploadDocument({ config, key, datasetId, filename, content });
        } else {
          throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? ''));
        return {
          ok: true,
          action,
          data,
          ...(pi.flagged ? { security_warnings: pi.flags } : {}),
        };
      },
    },
  ];
}
