import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { FireflyClient, normalizePath } from './core/src/client.js';
import { assertNotForbiddenAction } from './core/src/policy.js';
import { resolveWorkspacePath } from './core/src/workspace.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validatePositiveDecimalAmount(amount) {
  const s = String(amount ?? '').trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(s) || Number(s) <= 0 || !Number.isFinite(Number(s))) {
    throw Object.assign(new Error(`Invalid financial amount "${s}": must be a positive decimal string`), { code: 'E_INVALID_AMOUNT' });
  }
  return s;
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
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
        if (typeof input.out_path === 'string' && input.out_path.length > 0) {
          sandbox.resolve(input.out_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.FIREFLY_API_TOKEN && (input.base_url || process.env.FIREFLY_BASE_URL)),
              base_url: input.base_url || process.env.FIREFLY_BASE_URL || null,
              sandbox_root_ready: true,
            },
          };
        }

        // Always enforce policy & client destructive-endpoint block unconditionally (even if approved=true)
        assertNotForbiddenAction(action);
        if (typeof input.endpoint_path === 'string' && input.endpoint_path.length > 0) {
          normalizePath(input.endpoint_path);
        }

        if (action === 'create_transaction' && input.approved !== true) {
          throw Object.assign(
            new Error('Approval required for Firefly III create_transaction: pass approved=true explicitly.'),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const baseUrl = String(input.base_url || process.env.FIREFLY_BASE_URL || '').trim();
        const token = String(process.env.FIREFLY_API_TOKEN || '').trim();
        if (!baseUrl || !token) {
          throw Object.assign(new Error('FIREFLY_BASE_URL and FIREFLY_API_TOKEN are required'), { code: 'E_AUTH_MISSING' });
        }
        const client = new FireflyClient({ baseUrl, requestTimeoutMs: 15000 }, token);

        let data;
        if (action === 'list_accounts') {
          data = await client.get('accounts');
        } else if (action === 'list_transactions') {
          data = await client.get('transactions', { query: { start: input.start_date, end: input.end_date } });
        } else if (action === 'summary_report') {
          data = await client.get('summary/basic', { query: { start: input.start_date || '2026-01-01', end: input.end_date || '2026-12-31' } });
        } else if (action === 'create_transaction') {
          const payload = input.payload && typeof input.payload === 'object' ? input.payload : {};
          const splits = Array.isArray(payload.transactions) ? payload.transactions : [payload];
          if (splits.length === 0) throw Object.assign(new Error('At least one transaction split is required'), { code: 'E_INVALID_INPUT' });
          for (const sp of splits) {
            validatePositiveDecimalAmount(sp?.amount);
          }
          data = await client.post('transactions', { body: { transactions: splits } });
        } else if (action === 'export_csv') {
          const outRel = input.out_path || 'firefly-export.csv';
          const { full, relative: rel } = await resolveWorkspacePath({ sandbox }, outRel, 'out_path');
          const txns = await client.get('transactions', { query: { start: input.start_date, end: input.end_date } });
          const rows = Array.isArray(txns?.data) ? txns.data : [];
          const lines = ['id,date,description,amount'];
          for (const item of rows) {
            const sp = item?.attributes?.transactions?.[0] || {};
            lines.push([item?.id || '', sp.date || '', sp.description || '', sp.amount || ''].map(csvEscape).join(','));
          }
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, lines.join('\n') + '\n', 'utf8');
          data = { out_path: rel, row_count: rows.length };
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
