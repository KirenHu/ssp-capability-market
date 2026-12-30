/**
 * SSP Service Adapter for ssp-cap-sap-alv-report-gateway
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, SapError, SapReportsService } from './core/service.js';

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

function scanResultStrings(obj, sandbox, flags = []) {
  if (typeof obj === 'string') {
    const r = sandbox.sanitizeUntrustedText(obj, { field: 'sap_payload' });
    if (r.flagged) flags.push(...r.flags);
    return flags;
  }
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 100)) scanResultStrings(item, sandbox, flags);
  } else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) scanResultStrings(v, sandbox, flags);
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
    mkTool('sap_alv_report_execute', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = String(input.action || 'status').trim().toLowerCase();
      const responseBytes = Number.isInteger(input.response_bytes_limit) && input.response_bytes_limit > 0
        ? input.response_bytes_limit
        : LIMITS.responseBytes;
      const service = new SapReportsService({ settingsFile: null, responseBytes });

      try {
        if (action === 'status' || action === 'settings') {
          return {
            ok: true,
            mode: 'local_status',
            settings_persisted: false,
            configured_from_env: Boolean(process.env.SAP_ALV_ENDPOINT),
            limits: LIMITS,
            connections: service.status().connections,
            prompt_injection_flags: [],
          };
        }

        const endpoint = String(input.endpoint || process.env.SAP_ALV_ENDPOINT || '').trim();
        const username = String(input.username || process.env.SAP_ALV_USER || '').trim();
        const password = String(input.password || process.env.SAP_ALV_PASSWORD || '');
        const sapClient = input.sap_client !== undefined ? String(input.sap_client) : (process.env.SAP_ALV_CLIENT || '');
        const mode = input.mode || 'intfid';
        const allowUntrustedTls = input.allow_untrusted_tls === true;

        const conn = await service.connect({
          endpoint,
          username,
          password,
          mode,
          ...(sapClient ? { sapClient } : {}),
          allowUntrustedTls,
        });

        try {
          if (action === 'catalog' || action === 'list' || action === 'connect') {
            const flags = scanResultStrings(conn.tcodes, sandbox);
            return { ok: true, action, endpoint: conn.endpoint, username: conn.username, tcodes: conn.tcodes, prompt_injection_flags: flags };
          }
          if (action === 'meta') {
            const meta = await service.meta({
              connectionId: conn.connectionId,
              tcode: input.tcode,
              ...(input.variant !== undefined ? { variant: input.variant } : {}),
            });
            const flags = scanResultStrings(meta, sandbox);
            return { ok: true, action, tcode: input.tcode, meta, prompt_injection_flags: flags };
          }
          if (action === 'run') {
            const out = await service.run({
              connectionId: conn.connectionId,
              tcode: input.tcode,
              ...(input.variant !== undefined ? { variant: input.variant } : {}),
              selection: input.selection ?? [],
              ...(input.max_rows !== undefined ? { max_rows: input.max_rows } : {}),
            });
            const flags = scanResultStrings(out.rows, sandbox);
            return { ok: true, action, tcode: input.tcode, ...out, prompt_injection_flags: flags };
          }
          if (action === 'disconnect') {
            service.disconnect({ connectionId: conn.connectionId });
            return { ok: true, action, disconnected: true, connections_remaining: service.status().connections.length, prompt_injection_flags: [] };
          }
          throw new SapError('INVALID_ACTION', `Unsupported action: ${action}`);
        } finally {
          service.disconnect({ connectionId: conn.connectionId });
        }
      } finally {
        service.dispose();
      }
    }),
  ];
}
