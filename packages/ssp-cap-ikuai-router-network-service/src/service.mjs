import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { client, guardWrite, loadConfig, normalizeUrl, TOOLS } from './core/server/ikuai-mcp-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const ACTION_MAP = {
  status: 'ikuai_status',
  interfaces: 'ikuai_interfaces',
  online_devices: 'ikuai_online_devices',
  dhcp_pools: 'ikuai_dhcp_pools',
  dhcp_bindings: 'ikuai_dhcp_bindings',
  dns_config: 'ikuai_dns_config',
  static_routes: 'ikuai_static_routes',
};
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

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
          const cfg = loadConfig({ url: input.url });
          const parsedUrl = normalizeUrl(cfg.url);
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(cfg.pass),
              url: parsedUrl.origin,
              allow_writes: cfg.allowWrites,
              sandbox_root_ready: true,
            },
          };
        }

        if (['add', 'del', 'delete', 'edit', 'enable', 'disable'].includes(String(action).toLowerCase())) {
          const blocked = guardWrite(action, input.approved === true);
          if (blocked) throw blocked;
          throw Object.assign(new Error(`Write action "${action}" is not exposed on read-only query tool`), { code: 'E_WRITE_BLOCKED' });
        }

        const internalName = ACTION_MAP[action];
        if (!internalName) {
          throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
        }

        const prevUrl = client.overrideUrl;
        client.overrideUrl = input.url || undefined;
        if (input.url) {
          normalizeUrl(input.url);
          client.cookie = null;
          client.loginAt = 0;
        }
        try {
          const inner = TOOL_BY_NAME.get(internalName);
          const data = await inner.run({ limit: input.limit ?? 50, offset: input.offset ?? 0 });
          const pi = sanitizeUntrustedText(JSON.stringify(data ?? ''));
          return {
            ok: true,
            action,
            data,
            ...(pi.flagged ? { security_warnings: pi.flags } : {}),
          };
        } finally {
          client.overrideUrl = prevUrl;
        }
      },
    },
  ];
}
