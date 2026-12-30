import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { renderSrt, renderText } from './core/lib/format.mjs';
import { estimateJob, gate, transcribe } from './core/lib/transcribe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactSecret(text, secret) {
  let out = String(text ?? '');
  if (secret && secret.length >= 4) out = out.split(secret).join('***REDACTED***');
  return out;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'audio_asr_probe_and_transcribe',
      description: map.audio_asr_probe_and_transcribe.description,
      inputSchema: map.audio_asr_probe_and_transcribe.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.file_path === 'string' && input.file_path.length > 0) {
          sandbox.resolve(input.file_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.ASR_API_KEY || process.env.OPENAI_API_KEY),
              base_url: process.env.ASR_BASE_URL || 'https://api.openai.com/v1',
              sandbox_ready: true,
            },
          };
        }

        if (!input.file_path) throw new Error('file_path is required');
        const absFile = sandbox.resolve(input.file_path, { mustExist: true, allowRoot: false });
        const apiKey = String(input.api_key || process.env.ASR_API_KEY || process.env.OPENAI_API_KEY || '').trim();
        const baseUrl = String(input.base_url || process.env.ASR_BASE_URL || 'https://api.openai.com/v1').trim();

        const rawOptions = {
          model: input.model || 'whisper-1',
          pricePerMinute: input.price_per_min_usd !== undefined ? Number(input.price_per_min_usd) : 0.006,
          maxUsd: input.max_usd !== undefined ? Number(input.max_usd) : 1.0,
          baseUrl,
          apiKey,
        };

        if (action === 'probe_and_estimate') {
          const est = await estimateJob(absFile, rawOptions);
          const decision = gate(est);
          return { ok: true, action, data: { estimate: est, gate: decision } };
        }

        if (action === 'transcribe') {
          try {
            const res = await transcribe(absFile, rawOptions);
            if (res.refused === true || res.gate?.allowed === false) {
              return { ok: false, action, data: { refused: true, refusal: res.refusal || res.gate?.refusal || null, gate: res.gate, estimate: res.estimate } };
            }
            if (res.degraded === true) {
              const cleanDetail = redactSecret(res.degradedDetail || res.detail || res.notes?.join('; ') || 'Provider transcription failed', apiKey);
              const err = new Error(cleanDetail);
              err.code = 'E_PROVIDER_ERROR';
              err.reason = res.degradedReason || 'provider_error';
              throw err;
            }
            const fmt = input.format || 'json';
            let formatted = null;
            if (fmt === 'srt') formatted = renderSrt(res);
            else if (fmt === 'text') formatted = renderText(res);
            const pi = sanitizeUntrustedText(res.transcript?.text || '');
            return {
              ok: true,
              action,
              data: { ...res, ...(formatted !== null ? { formatted } : {}) },
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          } catch (err) {
            if (err && typeof err.message === 'string') err.message = redactSecret(err.message, apiKey);
            if (err && typeof err.detail === 'string') err.detail = redactSecret(err.detail, apiKey);
            throw err;
          }
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
