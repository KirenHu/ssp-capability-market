import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { createRuntime, materializePolicies } from './core/src/config.mjs';
import { getManifest, listCapabilityIds } from './core/src/capability.mjs';
import { listBackends } from './core/src/backends/index.mjs';
import { classifyOperation, riskRank } from './core/src/risk.mjs';
import { decideEgress } from './core/src/netpolicy.mjs';
import { loadRegistry, saveRegistry, summarize } from './core/src/state/registry.mjs';
import { appendAudit } from './core/src/audit.mjs';
import { request, postJson } from './core/src/util/http.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateHttpUrl(raw) {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!v) throw Object.assign(new Error('endpoint_url is required'), { code: 'E_POLICY_VIOLATION' });
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid endpoint_url: ${v}`), { code: 'E_POLICY_VIOLATION' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Disallowed URL scheme: ${u.protocol}`), { code: 'E_POLICY_VIOLATION' });
  }
  return u;
}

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
        const modelPathArg = input.model_path || input.config?.model_path || input.config?.modelPath;
        if (typeof modelPathArg === 'string' && modelPathArg.length > 0) {
          sandbox.resolve(modelPathArg, { mustExist: false, allowRoot: true });
        }

        const stateRoot = sandbox.resolve('inference-state', { mustExist: false, allowRoot: false });
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              state_root: path.relative(sandbox.root, stateRoot),
              backends: listBackends().map((b) => b.id || b.name || String(b)),
              capabilities: listCapabilityIds(),
              sandbox_root_ready: true,
            },
          };
        }

        const runtime = await createRuntime({ root: stateRoot });
        await materializePolicies(runtime.paths);

        let data;
        if (action === 'list_backends') {
          const capManifest = getManifest();
          data = {
            backends: listBackends().map((b) => ({
              id: b.id || b.name,
              driver: b.driver || 'docker',
              description: b.description || '',
            })),
            capability_ids: listCapabilityIds(),
            manifest_version: capManifest?.version || '1',
          };
        } else if (action === 'health_check') {
          const parsedUrl = validateHttpUrl(input.endpoint_url);
          const base = parsedUrl.origin + (parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, ''));
          const timeoutMs = Math.min(Math.max(Number(input.config?.timeoutMs) || 3000, 100), 15000);
          const checks = [];
          let failedStage = null;

          const hRes = await request(`${base}/health`, { timeoutMs });
          const healthOk = Boolean(hRes.ok && hRes.status === 200);
          checks.push({ stage: 'health', ok: healthOk, status: hRes.status ?? null, error: hRes.error ?? null });
          if (!healthOk) failedStage = 'health';

          const mRes = await request(`${base}/v1/models`, { timeoutMs });
          let modelsParsed = null;
          let modelsJsonOk = false;
          if (mRes.ok && mRes.status === 200) {
            try {
              modelsParsed = JSON.parse(mRes.body);
              modelsJsonOk = Boolean(modelsParsed && Array.isArray(modelsParsed.data));
            } catch {
              modelsJsonOk = false;
            }
          }
          const modelMatched = modelsJsonOk && (!input.model_name || modelsParsed.data.some((m) => m.id === input.model_name));
          checks.push({
            stage: 'models',
            ok: Boolean(mRes.ok && mRes.status === 200 && modelMatched),
            status: mRes.status ?? null,
            json_valid: modelsJsonOk,
            models: modelsJsonOk ? modelsParsed.data.map((m) => m.id) : [],
          });
          if (!failedStage && !checks[checks.length - 1].ok) failedStage = 'models';

          let forwardOk = true;
          if (!failedStage && input.model_name && input.config?.probeForward !== false) {
            const fRes = await postJson(
              `${base}/v1/chat/completions`,
              { model: input.model_name, messages: [{ role: 'user', content: 'ping' }], max_tokens: 4 },
              { timeoutMs }
            );
            forwardOk = Boolean(fRes.ok && fRes.status === 200 && Array.isArray(fRes.json?.choices) && fRes.json.choices.length > 0);
            checks.push({ stage: 'forward', ok: forwardOk, status: fRes.status ?? null });
            if (!forwardOk) failedStage = 'forward';
          }

          await appendAudit(runtime, { op: 'health_check', endpoint: base, ok: failedStage === null, failedStage }).catch(() => {});
          data = { healthy: failedStage === null, failed_stage: failedStage, endpoint: base, checks };
        } else if (action === 'evaluate_risk') {
          const cfg = input.config && typeof input.config === 'object' ? input.config : {};
          const maxMemRatio = cfg.maxMemRatio ?? cfg.gpuMemoryUtilization;
          if (maxMemRatio !== undefined && (typeof maxMemRatio !== 'number' || !Number.isFinite(maxMemRatio) || maxMemRatio <= 0 || maxMemRatio > 1.0)) {
            throw Object.assign(
              new Error(`Unsafe memory ratio ${maxMemRatio}: must be within (0, 1.0]`),
              { code: 'E_POLICY_VIOLATION' }
            );
          }
          if (cfg.port !== undefined) {
            const p = Number(cfg.port);
            if (!Number.isInteger(p) || p < 1024 || p > 65535) {
              throw Object.assign(new Error(`Unsafe or invalid port: ${cfg.port}`), { code: 'E_POLICY_VIOLATION' });
            }
          }
          if (input.endpoint_url) validateHttpUrl(input.endpoint_url);
          const cap = cfg.capability || 'deploy';
          const riskClass = classifyOperation({ cap, production: Boolean(cfg.production) });
          data = { capability: cap, risk_class: riskClass, risk_rank: riskRank(riskClass), policy_passed: true };
        } else if (action === 'check_netpolicy') {
          const parsedUrl = validateHttpUrl(input.endpoint_url || input.config?.endpoint_url);
          const decision = decideEgress(runtime.policy.network, parsedUrl.href, { purpose: input.config?.purpose || 'general' });
          data = { url: parsedUrl.href, host: parsedUrl.hostname, decision };
        } else if (action === 'list_registry') {
          const reg = await loadRegistry(runtime);
          await saveRegistry(runtime, reg);
          const endpoints = Array.isArray(reg?.endpoints) ? reg.endpoints.map(summarize) : [];
          data = { registry_file: path.relative(sandbox.root, runtime.paths.registryFile), count: endpoints.length, endpoints };
        } else {
          throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? ''));
        return {
          ok: true,
          action,
          data,
          ...(pi.flagged ? { security_warnings: pi.flags } : {}),
        };
      },
    },
  ];
}
