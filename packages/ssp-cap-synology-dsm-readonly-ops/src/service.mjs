import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { SynologyClient, compact } from './core/lib/synology.js';
import { collectOverview } from './core/lib/overview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const READONLY_METHODS = new Set(['info', 'get', 'list', 'load_info', 'query', 'status', 'getinfo']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactSecret(msg, secret) {
  let out = String(msg ?? '');
  if (secret && secret.length > 0) out = out.split(secret).join('[REDACTED]');
  return out;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'synology_dsm_readonly_inspect',
      description: map.synology_dsm_readonly_inspect.description,
      inputSchema: map.synology_dsm_readonly_inspect.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        const endpoint = input.endpoint || process.env.SYNOLOGY_URL || '';
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(endpoint && process.env.SYNOLOGY_USERNAME && process.env.SYNOLOGY_PASSWORD),
              readonly_enforced: true,
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'query_api') {
          const api = String(input.api || '').trim();
          const method = String(input.method || 'info').trim().toLowerCase();
          if (!/^SYNO\.[A-Za-z0-9_.]+$/.test(api)) {
            const err = new Error(`Invalid SYNO API name: ${api}`);
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          if (!READONLY_METHODS.has(method)) {
            const err = new Error(`Read-only policy blocked non-readonly DSM method '${method}' on ${api}`);
            err.code = 'E_READONLY_VIOLATION';
            throw err;
          }
        }

        const password = process.env.SYNOLOGY_PASSWORD || '';
        const client = new SynologyClient({
          endpoint,
          username: process.env.SYNOLOGY_USERNAME || '',
          password,
          rejectUnauthorized: input.allow_insecure_tls !== true,
        });

        try {
          await client.login();
          let data;
          if (action === 'overview') {
            data = compact(await collectOverview(client));
          } else if (action === 'health_check') {
            const overview = compact(await collectOverview(client));
            const anomalies = overview.anomalies || [];
            const criticalCount = anomalies.filter((a) => a.level === 'critical').length;
            const warnCount = anomalies.filter((a) => a.level === 'warn').length;
            data = {
              status: criticalCount > 0 ? 'critical' : (warnCount > 0 ? 'warn' : 'healthy'),
              critical_count: criticalCount,
              warn_count: warnCount,
              anomalies,
              volumes: overview.volumes,
              pools: overview.pools,
              disks: overview.disks,
            };
          } else if (action === 'query_api') {
            const result = await client.call(String(input.api), String(input.method || 'info'), {}, { version: input.version || 1 });
            data = compact({ api: input.api, method: input.method || 'info', result });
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
        } catch (err) {
          if (err instanceof Error) {
            err.message = redactSecret(redactSecret(err.message, password), client.sid || '');
          }
          throw err;
        } finally {
          await client.logout();
        }
      },
    },
  ];
}
