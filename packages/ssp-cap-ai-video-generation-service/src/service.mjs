import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  pollDashScopeOnce,
  resolveProvider,
  resolveReferenceImage,
  submitDashScopeOnly,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactSecret(msg, secret) {
  let out = String(msg ?? '');
  if (secret && secret.length >= 4) out = out.split(secret).join('***REDACTED***');
  return out;
}

function validateEndpointBase(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    const err = new Error(`Invalid endpoint_base: ${raw}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  const isLoop = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoop)) {
    const err = new Error(`Rejected unsafe endpoint_base protocol: ${u.protocol}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'ai_video_generate_and_poll',
      description: map.ai_video_generate_and_poll.description,
      inputSchema: map.ai_video_generate_and_poll.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        for (const k of ['path', 'source_image_path', 'out_path']) {
          if (typeof input[k] === 'string' && input[k].length > 0) {
            sandbox.resolve(input[k], { mustExist: false, allowRoot: true });
          }
        }

        const provider = input.provider || 'dashscope';
        const action = input.action;
        if (!action) {
          const prof = resolveProvider({ provider });
          return {
            ok: true,
            provider,
            action: 'status',
            data: {
              configured: Boolean(process.env[prof.apiKeyEnv]),
              api_key_env: prof.apiKeyEnv,
              sandbox_ready: true,
            },
          };
        }

        if (action === 'validate_reference_image') {
          if (!input.source_image_path) throw new Error('source_image_path is required');
          const absImg = sandbox.resolve(input.source_image_path, { mustExist: true, allowRoot: false });
          const ref = await resolveReferenceImage({
            sourcePath: path.relative(dataDir, absImg),
            workspaceRoot: dataDir,
            maxBytes: 10 * 1024 * 1024,
          });
          return {
            ok: true,
            provider,
            action,
            data: { valid: true, media_type: ref.mediaType, bytes: ref.data.length },
          };
        }

        if (action === 'submit_video' && input.approved !== true) {
          const err = new Error('submit_video is a billable operation and requires explicit approved=true.');
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        const prof = resolveProvider({ provider });
        const apiKey = String(input.api_key || process.env[prof.apiKeyEnv] || '').trim();
        if (!apiKey) {
          const err = new Error(`Missing provider API key env ${prof.apiKeyEnv}`);
          err.code = 'E_NOT_CONFIGURED';
          throw err;
        }
        const endpoint = validateEndpointBase(input.endpoint_base || prof.endpoint || prof.baseURL);

        try {
          if (action === 'submit_video') {
            const prompt = String(input.prompt || '').trim();
            if (!prompt) throw new Error('prompt is required');
            let sourceImage = null;
            if (input.source_image_path) {
              const absImg = sandbox.resolve(input.source_image_path, { mustExist: true, allowRoot: false });
              sourceImage = await resolveReferenceImage({
                sourcePath: path.relative(dataDir, absImg),
                workspaceRoot: dataDir,
                maxBytes: 10 * 1024 * 1024,
              });
            }
            const res = await submitDashScopeOnly({
              endpoint,
              apiKey,
              model: input.model || prof.model,
              prompt,
              sourceImage,
            });
            return { ok: true, provider, action, data: { task_id: res.task_id, status: 'PENDING' } };
          }

          if (action === 'poll_task') {
            if (!input.task_id) throw new Error('task_id is required');
            const polled = await pollDashScopeOnce({
              endpoint,
              apiKey,
              taskId: String(input.task_id),
            });
            if (polled.status === 'FAILED' || polled.status === 'UNKNOWN') {
              return {
                ok: false,
                provider,
                action,
                data: { task_id: polled.task_id, status: polled.status, message: polled.message || 'Video task failed', saved_path: null },
              };
            }
            let savedRel = null;
            if (polled.downloaded && input.out_path) {
              const outAbs = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
              fs.mkdirSync(path.dirname(outAbs), { recursive: true });
              fs.writeFileSync(outAbs, polled.downloaded.data);
              savedRel = path.relative(dataDir, outAbs);
            }
            const pi = sanitizeUntrustedText(polled.message || '');
            return {
              ok: true,
              provider,
              action,
              data: {
                task_id: polled.task_id,
                status: polled.status,
                video_url: polled.video_url,
                bytes: polled.downloaded ? polled.downloaded.data.length : 0,
                saved_path: savedRel,
              },
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          }

          throw new Error(`Unsupported action: ${action}`);
        } catch (err) {
          if (err && typeof err.message === 'string') {
            err.message = redactSecret(err.message, apiKey);
          }
          throw err;
        }
      },
    },
  ];
}
