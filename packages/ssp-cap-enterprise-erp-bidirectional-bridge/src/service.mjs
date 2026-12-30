/**
 * SSP Service Adapter for ssp-cap-enterprise-erp-bidirectional-bridge
 */
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapter } from './core/lib/adapters/index.js';
import { normalizeConfig } from './core/lib/config.js';
import { JsonlLedger, ledgerPaths } from './core/lib/ledger.js';
import { SecretStore } from './core/lib/secrets.js';
import { hmacHex } from './core/lib/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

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

function redactSecrets(msg, secrets) {
  let out = String(msg || '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) out = out.split(s).join('[redacted]');
  }
  return out;
}

function scanStrings(obj, sandbox, flags = []) {
  if (typeof obj === 'string') {
    const r = sandbox.sanitizeUntrustedText(obj, { field: 'erp_payload' });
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
    mkTool('erp_bridge_query_and_draft', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const bridgeDir = path.join(dataDir, 'erp-bridge');
      await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
      const action = String(input.action || 'status').trim().toLowerCase();

      if (action === 'status') {
        const paths = ledgerPaths(bridgeDir);
        const inbox = new JsonlLedger(paths.inbox, 'inbox');
        const outbox = new JsonlLedger(paths.outbox, 'outbox');
        await Promise.all([inbox.open(), outbox.open()]);
        return {
          ok: true,
          mode: 'local_status',
          data_dir: sandbox.toRelative(bridgeDir),
          inbox_entries: inbox.list().length,
          outbox_entries: outbox.list().length,
          supported_adapters: ['http-gateway', 'odoo'],
          prompt_injection_flags: [],
        };
      }

      if (action === 'ingest_event') {
        const paths = ledgerPaths(bridgeDir);
        const inbox = new JsonlLedger(paths.inbox, 'inbox');
        await inbox.open();
        const deliveryId = String(input.delivery_id || '').trim();
        if (!deliveryId) throw new Error('delivery_id is required for ingest_event');
        const existing = inbox.get(deliveryId);
        if (existing) {
          return { ok: true, action, deduplicated: true, delivery_id: deliveryId, entry: existing, prompt_injection_flags: [] };
        }
        const secrets = new SecretStore({}, bridgeDir);
        const secretRef = String(input.secret_ref || 'SSP_ERP_HMAC_SECRET');
        const resolvedSecret = await secrets.resolve(secretRef, { autoGenerate: false });
        const rawPayload = JSON.stringify(input.payload ?? {});
        const signature = hmacHex(resolvedSecret.value, rawPayload);
        const entry = await inbox.append({
          t: 'in',
          id: deliveryId,
          source: input.adapter || 'webhook',
          entity: input.entity || 'event',
          eventName: input.entity || 'event',
          payload: input.payload ?? {},
          signature: `sha256=${signature}`,
        });
        const flags = scanStrings(input.payload, sandbox);
        return { ok: true, action, deduplicated: false, delivery_id: deliveryId, entry, prompt_injection_flags: flags };
      }

      if (action === 'commit' && input.approved !== true) {
        const err = new Error('ERP draft commit is blocked: explicit approved=true is required.');
        err.code = 'E_APPROVAL_REQUIRED';
        throw err;
      }

      const adapterId = String(input.adapter || 'http-gateway');
      const allowPrivate = input.allow_private_network === true;
      const entitiesCfg = input.entities || {
        sales_order: { fields: ['id', 'name', 'partner_id', 'amount_total', 'state'], writable: true },
        purchase_order: { fields: ['id', 'name', 'partner_id', 'amount_total', 'state'], writable: true },
      };
      const adapterRaw =
        adapterId === 'odoo'
          ? {
              id: 'odoo',
              url: input.endpoint_url || process.env.ERP_ODOO_URL || '',
              db: input.db || process.env.ERP_ODOO_DB || 'erp',
              username: input.username || process.env.ERP_ODOO_USER || 'admin',
              passwordRef: input.password_ref || 'ERP_ODOO_PASSWORD',
              allowPrivateNetwork: allowPrivate,
              models: input.models || { sales_order: 'sale.order', purchase_order: 'purchase.order' },
              fields: input.fields || {
                sales_order: ['id', 'name', 'amount_total', 'state'],
                purchase_order: ['id', 'name', 'amount_total', 'state'],
              },
              writable: input.writable || { sales_order: true, purchase_order: true },
              timeoutMs: input.timeout_ms ?? 10000,
            }
          : {
              id: adapterId,
              baseUrl: input.endpoint_url || process.env.ERP_GATEWAY_URL || '',
              authRef: input.auth_ref || 'SSP_ERP_HMAC_SECRET',
              allowPrivateNetwork: allowPrivate,
              entities: entitiesCfg,
              timeoutMs: input.timeout_ms ?? 10000,
            };

      const { config } = normalizeConfig({
        dataDir: bridgeDir,
        inbound: { workspacePath: path.join(bridgeDir, 'workspace') },
        adapter: adapterRaw,
      });

      const secrets = new SecretStore({}, bridgeDir);
      const adapter = createAdapter(config.adapter, { secrets });
      const activeSecrets = [
        process.env.ERP_ODOO_PASSWORD || '',
        process.env.SSP_ERP_HMAC_SECRET || '',
      ];

      try {
        let result;
        if (action === 'query') {
          result = await adapter.query(String(input.entity || ''), input.filter || {}, { limit: input.limit ?? 20 });
        } else if (action === 'get') {
          result = await adapter.get(String(input.entity || ''), input.record_id);
        } else if (action === 'create_draft') {
          result = await adapter.createDraft(String(input.entity || ''), input.payload || {});
        } else if (action === 'commit') {
          result = await adapter.commit(String(input.entity || ''), String(input.draft_id || input.record_id || ''), input.payload || {});
        } else if (action === 'health') {
          result = await adapter.health();
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }
        const flags = scanStrings(result, sandbox);
        return { ok: true, adapter: adapter.id, action, result, prompt_injection_flags: flags };
      } catch (err) {
        const cleanErr = new Error(redactSecrets(err instanceof Error ? err.message : String(err), activeSecrets));
        cleanErr.code = err?.code || 'E_ERP_BRIDGE';
        throw cleanErr;
      }
    }),
  ];
}
