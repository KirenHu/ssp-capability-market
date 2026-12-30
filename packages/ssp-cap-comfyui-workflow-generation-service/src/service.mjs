import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { historyView, objectInfo, systemStats } from './core/lib/comfyui.js';
import { getRaw, postJson } from './core/lib/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateComfyUrl(raw) {
  const candidate = String(raw || process.env.COMFYUI_URL || 'http://127.0.0.1:8188').trim();
  let u;
  try {
    u = new URL(candidate);
  } catch {
    const err = new Error(`Invalid comfyui_url: ${candidate}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const err = new Error(`Rejected non-HTTP comfyui_url protocol: ${u.protocol}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

const MODEL_LOADER_MAP = {
  checkpoints: { node: 'CheckpointLoaderSimple', field: 'ckpt_name' },
  loras: { node: 'LoraLoader', field: 'lora_name' },
  vae: { node: 'VAELoader', field: 'vae_name' },
  controlnet: { node: 'ControlNetLoader', field: 'control_net_name' },
};

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'comfyui_workflow_ops',
      description: map.comfyui_workflow_ops.description,
      inputSchema: map.comfyui_workflow_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        process.env.SSP_DATA_DIR = dataDir;

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { comfyui_url: process.env.COMFYUI_URL || 'http://127.0.0.1:8188', output_dir: 'comfyui/output' },
          };
        }

        const comfyUrl = validateComfyUrl(input.comfyui_url);
        const prevUrl = process.env.COMFYUI_URL;
        process.env.COMFYUI_URL = comfyUrl;

        try {
          if (action === 'system_stats') {
            const stats = await systemStats({ timeoutMs: 10000 });
            return { ok: true, action, data: stats };
          }

          if (action === 'list_models') {
            const category = input.category || 'checkpoints';
            const spec = MODEL_LOADER_MAP[category];
            if (!spec) {
              const err = new Error(`Unsupported model category: ${category}`);
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            const info = await objectInfo(spec.node, { timeoutMs: 10000 });
            const reqInputs = info?.[spec.node]?.input?.required?.[spec.field];
            const models = Array.isArray(reqInputs?.[0]) ? reqInputs[0] : [];
            return { ok: true, action, data: { category, models, count: models.length } };
          }

          if (action === 'queue_prompt') {
            if (!input.workflow_json || typeof input.workflow_json !== 'object' || Array.isArray(input.workflow_json)) {
              const err = new Error('workflow_json object is required for queue_prompt');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            const res = await postJson(comfyUrl, '/prompt', { prompt: input.workflow_json }, { timeoutMs: 10000 });
            return { ok: true, action, data: res };
          }

          if (action === 'get_history') {
            const hist = await historyView({ promptId: input.prompt_id, timeoutMs: 10000 });
            const savedImages = [];
            const entry = hist?.[input.prompt_id] || hist;
            if (input.download_outputs === true && entry?.outputs) {
              for (const nodeOut of Object.values(entry.outputs)) {
                for (const img of (nodeOut.images || [])) {
                  const rawName = String(img.filename || '');
                  // Reject traversal filenames from untrusted ComfyUI responses
                  if (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
                    throw new SandboxError('E_SANDBOX_VIOLATION', `Rejected unsafe ComfyUI output filename: ${rawName}`);
                  }
                  const outAbs = sandbox.resolve(`comfyui/output/${rawName}`, { mustExist: false, allowRoot: false });
                  const qs = new URLSearchParams({ filename: rawName, subfolder: img.subfolder || '', type: img.type || 'output' });
                  const rawResp = await getRaw(comfyUrl, `/view?${qs.toString()}`, { timeoutMs: 10000 });
                  const rawBuf = Buffer.from(await rawResp.arrayBuffer());
                  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
                  fs.writeFileSync(outAbs, rawBuf);
                  savedImages.push(path.relative(dataDir, outAbs));
                }
              }
            }
            const pi = sanitizeUntrustedText(JSON.stringify(hist));
            return {
              ok: true,
              action,
              data: { history: hist, ...(savedImages.length ? { saved_images: savedImages } : {}) },
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          }

          throw new Error(`Unsupported action: ${action}`);
        } finally {
          if (prevUrl === undefined) delete process.env.COMFYUI_URL; else process.env.COMFYUI_URL = prevUrl;
        }
      },
    },
  ];
}
