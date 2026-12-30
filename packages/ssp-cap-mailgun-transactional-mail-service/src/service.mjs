import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { apiBase, readConfig } from './core/lib/config.js';
import { MailgunService } from './core/lib/service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const DOMAIN_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,251}[A-Za-z0-9]$/;
const CRLF_RE = /[\r\n\0]/;

function validateDomain(domain) {
  const d = String(domain ?? '').trim();
  if (!d || d.includes('..') || d.includes('/') || d.includes('\\') || !DOMAIN_RE.test(d)) {
    throw Object.assign(new Error(`Invalid Mailgun domain: ${d}`), { code: 'E_INVALID_INPUT' });
  }
  return d;
}

function assertNoCrlf(value, label) {
  const list = Array.isArray(value) ? value : [value];
  for (const item of list) {
    if (item !== undefined && item !== null && CRLF_RE.test(String(item))) {
      throw Object.assign(new Error(`CRLF/control character injection detected in ${label}`), { code: 'E_INVALID_INPUT' });
    }
  }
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

        const region = input.region || process.env.MAILGUN_REGION || 'us';
        const baseOverride = input.api_base || process.env.MAILGUN_API_BASE || '';
        const action = input.action;
        if (!action) {
          const resolvedBase = apiBase(region, baseOverride);
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.MAILGUN_API_KEY),
              api_base: resolvedBase,
              domain: input.domain || process.env.MAILGUN_DOMAIN || null,
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'send_message' && input.approved !== true) {
          throw Object.assign(
            new Error('Approval required for Mailgun send_message: pass approved=true explicitly.'),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const cfg = readConfig({
          domain: input.domain || process.env.MAILGUN_DOMAIN || '',
          region,
          apiBaseOverride: baseOverride,
          from: input.from || process.env.MAILGUN_FROM || '',
        });
        const svc = new MailgunService({}, cfg, { readAccounts: async () => ({ accounts: [] }) });

        let data;
        if (action === 'list_domains') {
          data = await svc.domains({ limit: input.limit });
        } else if (action === 'list_events') {
          const domain = validateDomain(input.domain || cfg.domain);
          data = await svc.events({ domain, limit: input.limit });
        } else if (action === 'send_message') {
          const domain = validateDomain(input.domain || cfg.domain);
          assertNoCrlf(input.from, 'from');
          assertNoCrlf(input.to, 'to');
          assertNoCrlf(input.subject, 'subject');
          if (!Array.isArray(input.to) || input.to.length === 0) {
            throw Object.assign(new Error('to must be a non-empty array of recipient addresses'), { code: 'E_INVALID_INPUT' });
          }
          data = await svc.send({
            domain,
            from: input.from || cfg.from,
            to: input.to,
            subject: input.subject || '',
            text: input.text || '',
          });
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
