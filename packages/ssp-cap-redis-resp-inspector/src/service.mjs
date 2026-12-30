import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { openRedis, connectionErrorCode } from './core/lib/host/connection-service.js';
import { parseDatabaseKeyspace } from './core/lib/redis-databases.js';
import { valuePrefix } from './core/lib/host/value-prefix.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const ALLOWED_ACTIONS = new Set(['ping', 'info', 'scan_keys', 'inspect_key']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactPassword(msg, password) {
  let s = String(msg ?? '');
  if (password && password.length > 0) s = s.split(password).join('[REDACTED]');
  return s;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'redis_resp_readonly_inspect',
      description: map.redis_resp_readonly_inspect.description,
      inputSchema: map.redis_resp_readonly_inspect.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { readonly_enforced: true, sandbox_root_ready: true },
          };
        }
        if (!ALLOWED_ACTIONS.has(action)) {
          const err = new Error(`Read-only policy blocked disallowed action: ${action}`);
          err.code = 'E_READONLY_VIOLATION';
          throw err;
        }
        if (!input.host || typeof input.host !== 'string') {
          const err = new Error('host is required');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }

        const password = process.env.REDIS_PASSWORD || '';
        const username = typeof input.username === 'string' ? input.username : (process.env.REDIS_USERNAME || '');
        const port = Number.isInteger(input.port) ? input.port : 6379;
        const db = Number.isInteger(input.db) ? input.db : 0;
        const settings = {
          host: input.host.trim(),
          port,
          username,
          password,
          tls: input.tls === true ? { caPem: '' } : null,
        };

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        let link = null;
        try {
          link = await openRedis(settings, controller.signal);
          if (db > 0) {
            await link.execute('SELECT', [String(db)], controller.signal, () => undefined);
          }

          let data;
          if (action === 'ping') {
            const reply = await link.execute('PING', [], controller.signal, () => undefined);
            data = { reply: Buffer.isBuffer(reply) ? reply.toString('utf8') : String(reply), db };
          } else if (action === 'info') {
            const dbsize = await link.execute('DBSIZE', [], controller.signal, () => undefined);
            const infoBuf = await link.execute('INFO', ['keyspace'], controller.signal, () => undefined);
            const infoText = Buffer.isBuffer(infoBuf) ? infoBuf.toString('utf8') : String(infoBuf ?? '');
            data = {
              db,
              dbsize: typeof dbsize === 'bigint' ? dbsize.toString() : String(dbsize),
              keyspace: parseDatabaseKeyspace(infoText),
              raw_info_preview: infoText.slice(0, 2048),
            };
          } else if (action === 'scan_keys') {
            const pattern = typeof input.pattern === 'string' && input.pattern.length > 0 ? input.pattern : '*';
            const count = Math.min(Math.max(Number(input.count) || 50, 1), 500);
            const reply = await link.execute('SCAN', ['0', 'MATCH', pattern, 'COUNT', String(count)], controller.signal, () => undefined);
            const nextCursor = Buffer.isBuffer(reply?.[0]) ? reply[0].toString('utf8') : String(reply?.[0] ?? '0');
            const rawKeys = Array.isArray(reply?.[1]) ? reply[1] : [];
            data = {
              cursor: nextCursor,
              keys: rawKeys.map((k) => Buffer.isBuffer(k) ? k.toString('utf8') : String(k)),
              count: rawKeys.length,
            };
          } else if (action === 'inspect_key') {
            if (typeof input.key !== 'string' || input.key.length === 0) {
              const err = new Error('key is required');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            const keyBuf = Buffer.from(input.key, 'utf8');
            const typeReply = await link.execute('TYPE', [keyBuf], controller.signal, () => undefined);
            const keyType = Buffer.isBuffer(typeReply) ? typeReply.toString('utf8') : String(typeReply);
            const pttl = await link.execute('PTTL', [keyBuf], controller.signal, () => undefined);
            let value = null;
            if (keyType === 'string') {
              const raw = await link.execute('GET', [keyBuf], controller.signal, () => undefined);
              value = Buffer.isBuffer(raw) ? { text: raw.toString('utf8'), base64: raw.toString('base64'), bytes: raw.length, preview: valuePrefix(raw) } : raw;
            } else if (keyType === 'hash') {
              const hscan = await link.execute('HSCAN', [keyBuf, '0', 'COUNT', '100'], controller.signal, () => undefined);
              const flat = Array.isArray(hscan?.[1]) ? hscan[1] : [];
              const fields = {};
              for (let i = 0; i + 1 < flat.length; i += 2) {
                fields[flat[i].toString('utf8')] = flat[i + 1].toString('utf8');
              }
              value = { fields };
            } else if (keyType === 'list') {
              const items = await link.execute('LRANGE', [keyBuf, '0', '99'], controller.signal, () => undefined);
              value = { items: (Array.isArray(items) ? items : []).map((b) => Buffer.isBuffer(b) ? b.toString('utf8') : String(b)) };
            }
            data = {
              key: input.key,
              type: keyType,
              pttl_ms: typeof pttl === 'bigint' ? pttl.toString() : String(pttl),
              value,
            };
          }

          const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
          return {
            ok: true,
            action,
            data,
            ...(pi.length > 0 ? { security_warnings: pi } : {}),
          };
        } catch (err) {
          const code = connectionErrorCode(err);
          const safeErr = new Error(redactPassword(`Redis read-only operation failed (${code})`, password));
          safeErr.code = `E_REDIS_${code.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
          safeErr.redis_code = code;
          throw safeErr;
        } finally {
          clearTimeout(timer);
          try { link?.close(); } catch {}
        }
      },
    },
  ];
}
