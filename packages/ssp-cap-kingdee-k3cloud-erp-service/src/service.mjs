/**
 * SSP Service Adapter for ssp-cap-kingdee-k3cloud-erp-service
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpTransport, KdClient, KdError } from './core/lib/kd-core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const WRITE_ACTIONS = new Set(['save', 'batch_save', 'submit', 'audit', 'unaudit', 'unsubmit', 'delete', 'delete_draft']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function redactSecrets(message, secrets) {
  let out = String(message || '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.split(s).join('[redacted]');
    }
  }
  return out;
}

function scanStrings(obj, sandbox, flags = []) {
  if (typeof obj === 'string') {
    const r = sandbox.sanitizeUntrustedText(obj, { field: 'kingdee_payload' });
    if (r.flagged) flags.push(...r.flags);
    return flags;
  }
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 100)) scanStrings(item, sandbox, flags);
  } else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) scanStrings(v, sandbox, flags);
  }
  return flags;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('kingdee_k3cloud_erp_ops', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = String(input.action || 'status').trim().toLowerCase();
      if (action === 'status') {
        return {
          ok: true,
          mode: 'local_status',
          configured_from_env: Boolean(process.env.KINGDEE_BASE_URL),
          write_approval_required: true,
          ssrf_private_blocked_by_default: true,
          prompt_injection_flags: [],
        };
      }

      if (WRITE_ACTIONS.has(action) && input.approved !== true) {
        throw new KdError('kd/approval-required', `Mutating ERP action "${action}" requires explicit approved=true.`);
      }

      const authMode = input.auth_mode || process.env.KINGDEE_AUTH_MODE || 'app';
      const baseUrl = input.base_url || process.env.KINGDEE_BASE_URL || '';
      const acctId = input.acct_id || process.env.KINGDEE_ACCT_ID || '';
      const userName = input.username || process.env.KINGDEE_USER || '';
      const appId = input.app_id || process.env.KINGDEE_APP_ID || '';
      const appSecret = input.app_secret || process.env.KINGDEE_APP_SECRET || '';
      const password = input.password || process.env.KINGDEE_PASSWORD || '';
      const allowPrivateNetwork = input.allow_private_network === true;
      const secrets = [appSecret, password];

      const config = {
        baseUrl,
        acctId,
        userName,
        authMode,
        ...(authMode === 'app' ? { appId, appSecret } : { password }),
        allowPrivateNetwork,
      };
      const transport = new HttpTransport(input.timeout_ms ?? 30_000, { allowPrivateNetwork });
      const client = new KdClient(config, transport);

      try {
        let data;
        if (action === 'login') {
          data = await client.login();
        } else if (action === 'query') {
          const fkRaw = input.field_keys || 'FID';
          const fieldKeys = Array.isArray(fkRaw)
            ? fkRaw.map(String)
            : String(fkRaw).split(',').map((s) => s.trim()).filter(Boolean);
          data = await client.executeBillQuery({
            formId: input.form_id,
            fieldKeys,
            filterString: input.filter_string || '',
            limit: input.limit ?? 50,
          });
        } else if (action === 'view') {
          const id = input.id !== undefined ? String(input.id) : undefined;
          const number = input.number_or_id !== undefined ? String(input.number_or_id) : undefined;
          data = await client.view(input.form_id, id, number);
        } else if (action === 'save') {
          data = await client.save({ formId: input.form_id, data: { Model: input.model || {} } });
        } else if (action === 'batch_save') {
          data = await client.batchSave({ formId: input.form_id, data: { Model: Array.isArray(input.model) ? input.model : [input.model || {}] } });
        } else if (action === 'submit') {
          data = await client.submit({ formId: input.form_id, numbers: input.number_or_id ? [String(input.number_or_id)] : [] });
        } else if (action === 'audit') {
          data = await client.audit({ formId: input.form_id, numbers: input.number_or_id ? [String(input.number_or_id)] : [] });
        } else if (action === 'delete') {
          data = await client.delete({ formId: input.form_id, numbers: input.number_or_id ? [String(input.number_or_id)] : [] });
        } else {
          throw new KdError('kd/invalid-action', `Unsupported action: ${action}`);
        }
        const flags = scanStrings(data, sandbox);
        return { ok: true, action, data, prompt_injection_flags: flags };
      } catch (err) {
        if (err instanceof KdError) {
          const safeMsg = redactSecrets(err.message, secrets);
          const safeDetails = err.details ? JSON.parse(redactSecrets(JSON.stringify(err.details), secrets)) : {};
          throw new KdError(err.code, safeMsg, safeDetails);
        }
        throw new KdError('kd/transport-error', redactSecrets(err instanceof Error ? err.message : String(err), secrets));
      }
    }),
  ];
}
