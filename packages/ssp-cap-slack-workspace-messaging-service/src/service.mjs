import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { isValidSlackApiUrl, requireToken, validateTokenFormat } from './core/lib/config.js';
import { createWebSlackClient, mapSlackError } from './core/lib/slack-client.js';
import { inspectProxyEnv } from './core/lib/transport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function scrubToken(msg, token) {
  let out = String(msg ?? '');
  if (token) out = out.split(token).join('[REDACTED]');
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]+\b/g, '[REDACTED]');
  return out;
}

function assertSafeChannel(channel) {
  const s = String(channel ?? '').trim();
  if (!s) throw new Error('channel is required');
  if (/(^|[\/])\.\.([\/]|$)/.test(s) || s.includes('/') || s.includes('\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid Slack channel identifier: ${s}`);
  }
  return s;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const def = manifest.tools[0];

  return [
    {
      name: def.name,
      description: def.description,
      inputSchema: def.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        const apiUrl = input.slack_api_url || process.env.SLACK_API_URL || '';
        if (!action) {
          const proxyStatus = inspectProxyEnv(process.env);
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.SLACK_BOT_TOKEN),
              slack_api_url: apiUrl || 'https://slack.com/api/',
              proxy_env_valid: proxyStatus.valid,
            },
          };
        }

        if (apiUrl && !isValidSlackApiUrl(apiUrl)) {
          const e = new Error(`Invalid slack_api_url (http:// or https:// required): ${apiUrl}`);
          e.code = 'E_INVALID_API_URL';
          throw e;
        }

        const token = requireToken({});
        const fmt = validateTokenFormat(token);
        if (!fmt.valid) {
          const e = new Error(scrubToken(fmt.reason, token));
          e.code = 'E_INVALID_TOKEN_FORMAT';
          throw e;
        }

        const client = createWebSlackClient(token, apiUrl || undefined);
        const signal = AbortSignal.timeout(20000);

        try {
          let data;
          if (action === 'health') {
            data = await client.authTest(signal);
          } else if (action === 'list_channels') {
            data = await client.listChannels(signal, { scope: 'all' });
          } else if (action === 'history') {
            const channel = assertSafeChannel(input.channel);
            data = await client.getHistory({ channel, limit: input.limit || 20 }, signal);
          } else if (action === 'thread') {
            const channel = assertSafeChannel(input.channel);
            data = await client.getThread({ channel, thread_ts: input.thread_ts, limit: input.limit || 20 }, signal);
          } else if (action === 'post_message' || action === 'reply_thread') {
            if (input.approved !== true) {
              const e = new Error(`${action} requires explicit approved=true`);
              e.code = 'E_APPROVAL_REQUIRED';
              throw e;
            }
            const channel = assertSafeChannel(input.channel);
            const text = String(input.text ?? '');
            if (!text.trim()) throw new Error('text is required');
            const params = { channel, text };
            if (action === 'reply_thread') params.thread_ts = input.thread_ts;
            data = await client.postMessage(params, signal);
          } else {
            throw new Error(`Unsupported Slack action: ${action}`);
          }

          const pi = sanitizeUntrustedText(JSON.stringify(data)).flags;
          return {
            ok: true,
            action,
            data,
            ...(pi.length > 0 ? { security_warnings: pi } : {}),
          };
        } catch (err) {
          if (err instanceof SandboxError || err?.code === 'E_APPROVAL_REQUIRED' || err?.code === 'E_INVALID_API_URL') {
            throw err;
          }
          const mapped = scrubToken(mapSlackError(err), token);
          const wrapped = new Error(mapped);
          wrapped.code = err?.data?.error || err?.code || 'E_SLACK_ERROR';
          throw wrapped;
        }
      },
    },
  ];
}
