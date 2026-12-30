import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  api,
  appendDiagLog,
  flattenApps,
  listDeployments,
  validateDokployUrl,
} from './core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolveCreds(input) {
  const urlRaw = input?.base_url || process.env.DOKPLOY_URL || '';
  const apiKey = process.env.DOKPLOY_API_KEY || '';
  const url = urlRaw ? validateDokployUrl(urlRaw) : '';
  return { url, apiKey };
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
        const action = input.action;
        if (!action) {
          const urlRaw = input.base_url || process.env.DOKPLOY_URL || '';
          const validUrl = urlRaw ? validateDokployUrl(urlRaw) : null;
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(validUrl && process.env.DOKPLOY_API_KEY),
              base_url: validUrl,
              sandbox_root_ready: true,
            },
          };
        }

        const logPath = sandbox.resolve('dokploy.log', { mustExist: false, allowRoot: false });
        if ((action === 'deploy' || action === 'redeploy') && input.approved !== true) {
          throw Object.assign(
            new Error(`Approval required for Dokploy mutating action "${action}": pass approved=true explicitly.`),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const creds = resolveCreds(input);
        let data;
        if (action === 'list_projects') {
          const projects = await api(creds, 'project.all');
          data = { projects, flattened_apps: flattenApps(projects) };
        } else if (action === 'get_application') {
          if (!input.application_id) throw Object.assign(new Error('application_id is required'), { code: 'E_INVALID_INPUT' });
          data = await api(creds, 'application.one', { query: { applicationId: String(input.application_id) } });
        } else if (action === 'list_deployments') {
          if (!input.application_id) throw Object.assign(new Error('application_id is required'), { code: 'E_INVALID_INPUT' });
          data = await listDeployments(creds, { id: String(input.application_id), kind: 'application' });
        } else if (action === 'deploy' || action === 'redeploy') {
          if (!input.application_id) throw Object.assign(new Error('application_id is required'), { code: 'E_INVALID_INPUT' });
          const endpoint = action === 'redeploy' ? 'application.redeploy' : 'application.deploy';
          data = await api(creds, endpoint, { method: 'POST', body: { applicationId: String(input.application_id) } });
        } else {
          throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
        }

        appendDiagLog(logPath, `action:${action}`, input.application_id || input.project_id || 'ok', creds.apiKey);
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
