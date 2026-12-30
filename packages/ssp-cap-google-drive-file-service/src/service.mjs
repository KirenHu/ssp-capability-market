import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { DriveService, escapeDriveQuery, guessMimeType } from './core/lib/drive.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateBaseUrl(raw) {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!v) return null;
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid Drive API base URL: ${v}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) Drive API base URL: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return v;
}

function buildDriveClient(input, sandbox) {
  const accessToken = (process.env.GDRIVE_ACCESS_TOKEN || '').trim();
  if (!accessToken) {
    throw Object.assign(new Error('GDRIVE_ACCESS_TOKEN is required'), { code: 'E_AUTH_MISSING' });
  }
  const baseOrigin = validateBaseUrl(input.api_base_url || process.env.GDRIVE_API_BASE);
  const driveBase = baseOrigin ? `${baseOrigin}/drive/v3` : undefined;
  const uploadBase = baseOrigin ? `${baseOrigin}/upload/drive/v3` : undefined;
  const memCreds = {
    async readRecord(key) {
      if (key.endsWith('/grant')) {
        return {
          kind: 'grant',
          payload: {
            accessToken,
            refreshToken: 'ephemeral',
            expiresAt: Date.now() + 3600_000,
            tokenType: 'Bearer',
            obtainedAt: Date.now(),
          },
        };
      }
      return undefined;
    },
    async modifyRecord() {},
    async deleteRecord() {},
  };
  return new DriveService(memCreds, { driveBase, uploadBase, sandbox });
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
        if (typeof input.local_path === 'string' && input.local_path.length > 0) {
          sandbox.resolve(input.local_path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.file_id === 'string' && input.file_id.length > 0) {
          sandbox.resolve(input.file_id, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.GDRIVE_ACCESS_TOKEN),
              api_base: process.env.GDRIVE_API_BASE || 'https://www.googleapis.com',
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'escape_query') {
          const raw = String(input.query ?? '');
          return {
            ok: true,
            action,
            data: { raw, escaped: escapeDriveQuery(raw) },
          };
        }

        if (action === 'upload' && input.approved !== true) {
          throw Object.assign(
            new Error('Approval required for Google Drive upload: pass approved=true explicitly.'),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const drive = buildDriveClient(input, sandbox);
        let data;
        if (action === 'list') {
          data = await drive.listFiles({
            nameContains: input.query || undefined,
            pageSize: input.page_size ?? 20,
          });
        } else if (action === 'get_meta') {
          if (!input.file_id) throw Object.assign(new Error('file_id is required'), { code: 'E_INVALID_INPUT' });
          data = await drive.getFile(String(input.file_id));
        } else if (action === 'download') {
          if (!input.file_id || !input.local_path) throw Object.assign(new Error('file_id and local_path are required'), { code: 'E_INVALID_INPUT' });
          const res = await drive.downloadFile(String(input.file_id), String(input.local_path), { overwrite: true });
          data = { ...res, path: path.relative(sandbox.root, res.path) };
        } else if (action === 'upload') {
          if (!input.local_path) throw Object.assign(new Error('local_path is required'), { code: 'E_INVALID_INPUT' });
          data = await drive.uploadFile(String(input.local_path), { mimeType: guessMimeType(String(input.local_path)) });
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
