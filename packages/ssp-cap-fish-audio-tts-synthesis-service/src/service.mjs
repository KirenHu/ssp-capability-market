import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  CONTROL_CHARACTERS,
  cleanSpeechText,
  synthesize,
  fetchModelIds,
  setFishApiBase,
  resolveEnvKey,
  MODEL_DEFAULT,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'fish_audio_tts_ops',
      description: map.fish_audio_tts_ops.description,
      inputSchema: map.fish_audio_tts_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedOut = null;
        if (typeof input.out_path === 'string' && input.out_path.length > 0) {
          const r = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: true });
          if (r !== sandbox.root) resolvedOut = r;
        }

        const apiBase = String(input.api_base || process.env.FISH_API_BASE || 'https://api.fish.audio').replace(/\/+$/, '');
        setFishApiBase(apiBase);

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(resolveEnvKey({})),
              api_base: apiBase,
              sandbox_root_ready: true,
            },
          };
        }

        const apiKey = resolveEnvKey({});
        if (action === 'list_voices') {
          if (!apiKey) {
            const err = new Error('Missing FISH_API_KEY in environment');
            err.code = 'E_MISSING_CREDENTIAL';
            throw err;
          }
          const models = await fetchModelIds(apiKey, [], new Map());
          const pi = sanitizeUntrustedText(JSON.stringify(models)).flags || [];
          return {
            ok: true,
            action,
            data: { models, count: models.length },
            ...(pi.length > 0 ? { security_warnings: pi } : {}),
          };
        }

        if (action === 'synthesize') {
          const voiceId = input.voice_id == null ? '' : String(input.voice_id);
          if (CONTROL_CHARACTERS.test(voiceId)) {
            const err = new Error('voice_id contains illegal control characters');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const rawText = typeof input.text === 'string' ? input.text : '';
          const cleaned = cleanSpeechText(rawText).trim();
          if (!cleaned) {
            const err = new Error('Synthesis text must not be empty');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          if (!apiKey) {
            const err = new Error('Missing FISH_API_KEY in environment');
            err.code = 'E_MISSING_CREDENTIAL';
            throw err;
          }
          const format = ['mp3', 'wav', 'opus'].includes(input.format) ? input.format : 'mp3';
          const outAbs = resolvedOut || sandbox.resolve(`fish-tts/output.${format}`, { mustExist: false, allowRoot: false });
          let audioBuf;
          try {
            audioBuf = await synthesize(cleaned, voiceId.trim(), MODEL_DEFAULT, format, apiKey, [], new Map(), { timeoutMs: 15000 });
          } catch (err) {
            const safeMsg = apiKey ? String(err?.message || err).split(apiKey).join('[REDACTED]') : String(err?.message || err);
            const wrapped = new Error(safeMsg);
            wrapped.code = err?.status ? `E_FISH_HTTP_${err.status}` : 'E_TTS_FAILED';
            wrapped.status = err?.status || 0;
            throw wrapped;
          }
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          fs.writeFileSync(outAbs, audioBuf);
          return {
            ok: true,
            action,
            data: {
              out_path: path.relative(sandbox.root, outAbs),
              format,
              bytes: audioBuf.length,
              voice_id: voiceId.trim() || null,
            },
          };
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
