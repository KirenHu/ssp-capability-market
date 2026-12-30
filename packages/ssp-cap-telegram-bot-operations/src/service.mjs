import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  getMe,
  getChat,
  getUpdates,
  sendMessage,
  editMessageText,
  deleteMessage,
  sendPhoto,
  redactBotToken,
} from './core/lib/api.js';
import { renderTool } from './core/lib/render.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const MAX_TG_TEXT_LEN = 4096;

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateApiBase(raw) {
  const urlStr = String(raw || 'https://api.telegram.org').trim();
  let u;
  try { u = new URL(urlStr); } catch {
    const err = new Error(`Invalid api_base: ${urlStr}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback)) {
    const err = new Error(`Rejected non-HTTPS non-loopback api_base: ${urlStr}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

function splitChunks(text, limit = MAX_TG_TEXT_LEN) {
  const out = [];
  for (let i = 0; i < text.length; i += limit) {
    out.push(text.slice(i, i + limit));
  }
  return out;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'telegram_bot_ops',
      description: map.telegram_bot_ops.description,
      inputSchema: map.telegram_bot_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedPhoto = null;
        if (typeof input.photo_path === 'string' && input.photo_path.length > 0) {
          const r = sandbox.resolve(input.photo_path, { mustExist: false, allowRoot: true });
          if (r !== sandbox.root) resolvedPhoto = r;
        }

        const apiBase = validateApiBase(input.api_base || process.env.TELEGRAM_API_BASE || 'https://api.telegram.org');
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { configured: Boolean(process.env.TELEGRAM_BOT_TOKEN), api_base: apiBase, sandbox_root_ready: true },
          };
        }

        const mutating = new Set(['send_message', 'edit_message', 'delete_message', 'send_photo']);
        if (mutating.has(action) && input.approved !== true) {
          const err = new Error(`Action '${action}' requires explicit approved: true`);
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        const cfg = {
          apiBase,
          botToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
          pollTimeout: 1,
          timeoutMs: 10000,
        };

        try {
          let data;
          if (action === 'get_me') {
            data = await getMe(cfg);
          } else if (action === 'get_chat') {
            if (input.chat_id == null) throw new Error('chat_id is required');
            data = await getChat(input.chat_id, cfg);
          } else if (action === 'get_updates') {
            data = await getUpdates(input.offset, cfg);
          } else if (action === 'send_message') {
            if (input.chat_id == null) throw new Error('chat_id is required');
            const text = String(input.text ?? '');
            if (!text.trim()) {
              const err = new Error('text is required');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            if (text.length > MAX_TG_TEXT_LEN) {
              if (input.chunk_long_message === true) {
                const chunks = splitChunks(text, MAX_TG_TEXT_LEN);
                const sent = [];
                for (const part of chunks) {
                  sent.push(await sendMessage({ chat_id: input.chat_id, text: part }, cfg));
                }
                data = { chunked: true, chunk_count: sent.length, messages: sent };
              } else {
                const err = new Error(`Message exceeds Telegram 4096-character limit (got ${text.length})`);
                err.code = 'E_MESSAGE_TOO_LONG';
                throw err;
              }
            } else {
              data = await sendMessage({ chat_id: input.chat_id, text }, cfg);
            }
          } else if (action === 'edit_message') {
            if (input.chat_id == null || input.message_id == null) throw new Error('chat_id and message_id are required');
            const text = String(input.text ?? '');
            if (text.length > MAX_TG_TEXT_LEN) {
              const err = new Error(`Edited message exceeds Telegram 4096-character limit (got ${text.length})`);
              err.code = 'E_MESSAGE_TOO_LONG';
              throw err;
            }
            data = await editMessageText({ chat_id: input.chat_id, message_id: input.message_id, text }, cfg);
          } else if (action === 'delete_message') {
            if (input.chat_id == null || input.message_id == null) throw new Error('chat_id and message_id are required');
            data = await deleteMessage(input.chat_id, input.message_id, cfg);
          } else if (action === 'send_photo') {
            if (input.chat_id == null || !resolvedPhoto) throw new Error('chat_id and photo_path inside --data are required');
            if (!fs.existsSync(resolvedPhoto)) throw new Error(`Photo file not found inside --data: ${input.photo_path}`);
            const bytes = fs.readFileSync(resolvedPhoto);
            data = await sendPhoto({ chat_id: input.chat_id, photo: `data:application/octet-stream;base64,${bytes.toString('base64')}`, caption: input.text || '' }, cfg);
          } else {
            throw new Error(`Unsupported action: ${action}`);
          }

          const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
          const rendered = renderTool(input, { ok: true, ...(typeof data === 'object' && data !== null ? data : { result: data }) });
          return {
            ok: true,
            action,
            data,
            summary: rendered?.[0]?.text || '',
            ...(pi.length > 0 ? { security_warnings: pi } : {}),
          };
        } catch (err) {
          if (err instanceof Error) {
            err.message = redactBotToken(err.message, cfg.botToken);
          }
          throw err;
        }
      },
    },
  ];
}
