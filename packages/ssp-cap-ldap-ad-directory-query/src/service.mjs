import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { LdapClient, buildUserFilter, escapeFilterValue } from './core/ldap.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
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
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.LDAP_BIND_PASSWORD),
              readonly: true,
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'escape_filter') {
          const raw = String(input.query ?? '');
          return {
            ok: true,
            action,
            data: { raw, escaped: escapeFilterValue(raw) },
          };
        }

        if (action === 'search_users') {
          const host = String(input.host || process.env.LDAP_HOST || '').trim();
          const baseDn = String(input.base_dn || process.env.LDAP_BASE_DN || '').trim();
          if (!host || !baseDn) {
            throw Object.assign(new Error('host and base_dn are required for search_users'), { code: 'E_INVALID_INPUT' });
          }
          const port = Number(input.port ?? process.env.LDAP_PORT ?? (input.tls ? 636 : 389));
          const tls = Boolean(input.tls);
          const bindDn = String(input.bind_dn || process.env.LDAP_BIND_DN || '').trim();
          const bindPassword = process.env.LDAP_BIND_PASSWORD || '';
          const filter = buildUserFilter(input.filter_type || 'account', String(input.query ?? ''));

          const client = new LdapClient({
            host,
            port,
            tls,
            timeoutMs: Math.min(Math.max(Number(input.timeout_ms) || 5000, 200), 30000),
          });
          try {
            await client.bind(bindDn, bindPassword);
            const res = await client.search({
              baseDn,
              filter,
              attributes: ['cn', 'sAMAccountName', 'mail', 'userPrincipalName', 'department', 'title'],
              pageSize: Math.min(Math.max(Number(input.page_size) || 50, 1), 500),
              maxEntries: Math.min(Math.max(Number(input.page_size) || 50, 1), 500),
            });
            const pi = sanitizeUntrustedText(JSON.stringify(res));
            return {
              ok: true,
              action,
              data: res,
              ...(pi.flagged ? { security_warnings: pi.flags } : {}),
            };
          } finally {
            await client.close();
          }
        }

        throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
      },
    },
  ];
}
