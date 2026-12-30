import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { createHttpClient } from './core/lib/http.js';
import { createApi } from './core/lib/api.js';
import { createGuard } from './core/lib/guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateUrl(raw) {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!v) throw Object.assign(new Error('OPENPROJECT_BASE_URL is required'), { code: 'E_INVALID_URL' });
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid OpenProject base_url: ${v}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) OpenProject URL: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return v;
}

function redactToken(err, token) {
  if (!token || !err) return err;
  const basic = Buffer.from(`apikey:${token}`).toString('base64');
  const scrub = (s) => String(s ?? '').split(token).join('[REDACTED]').split(basic).join('[REDACTED]');
  if (err.message) err.message = scrub(err.message);
  return err;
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
        if (typeof input.file_path === 'string' && input.file_path.length > 0) {
          sandbox.resolve(input.file_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.OPENPROJECT_API_TOKEN && (input.base_url || process.env.OPENPROJECT_BASE_URL)),
              base_url: input.base_url || process.env.OPENPROJECT_BASE_URL || null,
              sandbox_root_ready: true,
            },
          };
        }

        if ((action === 'create_work_package' || action === 'upload_attachment') && input.approved !== true) {
          throw Object.assign(
            new Error(`Approval required for OpenProject mutating action "${action}": pass approved=true explicitly.`),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const baseUrl = validateUrl(input.base_url || process.env.OPENPROJECT_BASE_URL);
        const token = String(process.env.OPENPROJECT_API_TOKEN || '').trim();
        if (!token) {
          throw Object.assign(new Error('OPENPROJECT_API_TOKEN is required'), { code: 'E_AUTH_MISSING' });
        }

        const guard = createGuard({ config: { readOnly: false, requireConfirmForWrites: true } });
        const api = createApi({
          baseUrl,
          resolveToken: async () => token,
          timeoutMs: 15000,
          rejectUnauthorized: true,
        });

        let data;
        try {
          if (action === 'list_projects') {
            data = await api.request.get('/api/v3/projects');
          } else if (action === 'list_work_packages') {
            data = await api.request.get('/api/v3/work_packages');
          } else if (action === 'get_work_package') {
            if (!input.work_package_id) throw Object.assign(new Error('work_package_id is required'), { code: 'E_INVALID_INPUT' });
            data = await api.request.get(`/api/v3/work_packages/${encodeURIComponent(String(input.work_package_id))}`);
          } else if (action === 'create_work_package') {
            guard.assertWritable();
            guard.assertConfirm({ confirm: input.approved === true }, 'create_work_package');
            if (!input.project_id) throw Object.assign(new Error('project_id is required'), { code: 'E_INVALID_INPUT' });
            data = await api.request.post(`/api/v3/projects/${encodeURIComponent(String(input.project_id))}/work_packages`, input.payload || {});
          } else if (action === 'list_time_entries') {
            data = await api.request.get('/api/v3/time_entries');
          } else if (action === 'upload_attachment') {
            guard.assertWritable();
            guard.assertConfirm({ confirm: input.approved === true }, 'upload_attachment');
            if (!input.work_package_id || !input.file_path) {
              throw Object.assign(new Error('work_package_id and file_path are required'), { code: 'E_INVALID_INPUT' });
            }
            const resolved = sandbox.resolve(String(input.file_path), { mustExist: true, allowRoot: false });
            const content = fs.readFileSync(resolved);
            const filename = path.basename(resolved);
            data = await api.request.upload(`/api/v3/work_packages/${encodeURIComponent(String(input.work_package_id))}/attachments`, {
              fields: { metadata: JSON.stringify({ fileName: filename }) },
              file: { field: 'file', filename, contentType: 'application/octet-stream', data: content },
            });
          } else {
            throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
          }
        } catch (err) {
          throw redactToken(err, token);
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
