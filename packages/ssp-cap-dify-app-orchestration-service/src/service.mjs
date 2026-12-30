import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  chatWithAgent,
  DEFAULT_CHAT_PATH,
  DEFAULT_LIST_PATH,
  DEFAULT_WORKFLOW_PATH,
  DifyError,
  fetchAgentList,
  normalizeBaseUrl,
} from './core/src/dify.js';
import { createStore, stateFilePath } from './core/src/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactKey(text, ...secrets) {
  let out = String(text ?? '');
  for (const sec of secrets) {
    if (sec && sec.length >= 4) out = out.split(sec).join('***REDACTED***');
  }
  return out;
}

function resolveValidatedBaseUrl(raw) {
  const candidate = String(raw || process.env.DIFY_BASE_URL || '').trim();
  if (!candidate) {
    throw new DifyError('not_configured', 'DIFY_BASE_URL is required.');
  }
  const normalized = normalizeBaseUrl(candidate);
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DifyError('invalid_url', `Unsupported Dify base URL protocol: ${parsed.protocol}`);
  }
  return normalized;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'dify_app_orchestrate',
      description: map.dify_app_orchestrate.description,
      inputSchema: map.dify_app_orchestrate.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const store = createStore({ file: stateFilePath(dataDir) });
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.DIFY_BASE_URL && process.env.DIFY_API_KEY),
              state_file: 'dify-apps/state.json',
            },
          };
        }

        if (action === 'list_saved_apps') {
          const st = store.data();
          return {
            ok: true,
            action,
            data: (st.agents || []).map(({ apiKey: _ignored, ...rest }) => rest),
          };
        }

        const baseUrl = resolveValidatedBaseUrl(input.base_url);
        const apiKey = String(input.api_key || process.env.DIFY_API_KEY || '').trim();
        const consoleToken = String(input.console_token || process.env.DIFY_CONSOLE_TOKEN || apiKey).trim();

        try {
          if (action === 'sync_apps') {
            const st = {
              baseUrl,
              listPath: DEFAULT_LIST_PATH,
              authMode: process.env.DIFY_CONSOLE_COOKIE ? 'cookie' : 'bearer',
              token: process.env.DIFY_CONSOLE_COOKIE || consoleToken,
              timeoutMs: 10000,
              responseMode: input.response_mode || 'blocking',
            };
            const list = await fetchAgentList(st);
            const agents = (list.candidates || list.items || list || []).map((c, idx) => ({
              toolName: `dify_app_${c.appId || c.id || idx}`,
              name: c.name || `App ${idx + 1}`,
              appId: c.appId || c.id || '',
              description: c.description || '',
              mode: c.mode || 'chat',
              requestUrl: c.mode === 'workflow' ? DEFAULT_WORKFLOW_PATH : DEFAULT_CHAT_PATH,
              apiKey: '', // Never persist plaintext API keys to disk
              responseMode: '',
              user: input.user || 'ssp-user',
              addedAt: new Date().toISOString(),
            }));
            store.update(() => ({
              version: 1,
              baseUrl,
              listPath: DEFAULT_LIST_PATH,
              authMode: 'bearer',
              token: '',
              responseMode: input.response_mode || 'blocking',
              timeoutMs: 15000,
              agents,
            }));
            return { ok: true, action, data: { synced_count: agents.length, apps: agents, state_file: 'dify-apps/state.json' } };
          }

          if (action === 'invoke_chat' || action === 'invoke_workflow') {
            if (!apiKey) {
              throw new DifyError('auth_missing', 'DIFY_API_KEY is required.');
            }
            const isWorkflow = action === 'invoke_workflow';
            const mode = isWorkflow ? 'workflow' : 'chat';
            const agent = {
              toolName: isWorkflow ? 'workflow_app' : 'chat_app',
              name: isWorkflow ? 'Workflow App' : 'Chat App',
              mode,
              requestUrl: isWorkflow ? DEFAULT_WORKFLOW_PATH : DEFAULT_CHAT_PATH,
              apiKey,
              responseMode: input.response_mode || 'blocking',
              user: input.user || 'ssp-user',
            };
            const state = {
              baseUrl,
              authMode: 'bearer',
              token: apiKey,
              responseMode: input.response_mode || 'blocking',
              timeoutMs: 10000,
            };
            const res = await chatWithAgent(agent, state, {
              query: input.query || '',
              inputs: input.inputs || {},
              user: input.user || 'ssp-user',
            });
            const pi = sanitizeUntrustedText(typeof res === 'string' ? res : JSON.stringify(res));
            return {
              ok: true,
              action,
              data: typeof res === 'object' && res !== null ? res : { answer: String(res) },
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          }

          throw new Error(`Unsupported action: ${action}`);
        } catch (err) {
          if (err && typeof err.message === 'string') {
            err.message = redactKey(err.message, apiKey, consoleToken);
          }
          throw err;
        }
      },
    },
  ];
}
