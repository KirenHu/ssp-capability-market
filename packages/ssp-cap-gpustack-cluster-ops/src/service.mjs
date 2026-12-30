import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { createRuntime } from './core/config.js';
import { HttpTransport } from './core/http.js';
import { GpuStackClient } from './core/api.js';
import { probeGateway } from './core/probe.js';
import { buildModelSpec } from './core/spec.js';
import { requireScope } from './core/permissions.js';
import { AuditLog } from './core/audit.js';
import { GpuStackError } from './core/errors.js';
import { normalizeBaseUrl } from './core/site.js';
import { registerSecret } from './core/redact.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

async function buildGpuStackContext(args = {}, dataDir, { allowWrites = false } = {}) {
  const gsDataDir = path.join(dataDir, 'gpustack');
  fs.mkdirSync(gsDataDir, { recursive: true });
  const rawBaseUrl = args.base_url !== undefined ? String(args.base_url).trim() : undefined;
  if (rawBaseUrl) {
    normalizeBaseUrl(rawBaseUrl);
  }
  const runtime = createRuntime({
    baseUrl: rawBaseUrl || '',
    dataDir: gsDataDir,
    secretsBackend: 'env',
    allowWrites,
    maxResponseBytes: Number.isFinite(args.max_response_bytes) ? args.max_response_bytes : undefined,
  });
  const settings = await runtime.resolveSettings({ tolerateSecretErrors: true });
  if (rawBaseUrl) {
    settings.baseUrl = normalizeBaseUrl(rawBaseUrl);
    settings.baseUrlSource = 'arg:base_url';
  }
  if (settings.apiKey) registerSecret(settings.apiKey);
  const transport = new HttpTransport({ settings, debug: () => {} });
  const client = new GpuStackClient({ settings, transport });
  const audit = new AuditLog({ dataDir: gsDataDir, enabled: true, debug: () => {} });
  return { runtime, settings, transport, client, audit };
}

async function handleClusterInspect(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      data: {
        ready: true,
        supported_actions: ['probe', 'list_workers', 'list_models', 'list_model_instances', 'get_usage'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const { client, audit } = await buildGpuStackContext(args, ctx.dataDir, { allowWrites: false });
  const perPage = Number.isInteger(args.per_page) ? args.per_page : 20;

  let data;
  if (action === 'probe') {
    data = await probeGateway(client, { timeoutMs: 8000 });
  } else if (action === 'list_workers') {
    const query = { perPage };
    if (Number.isInteger(args.cluster_id)) query.cluster_id = args.cluster_id;
    data = await client.list('/v1/workers', query);
  } else if (action === 'list_models') {
    const query = { perPage };
    if (Number.isInteger(args.cluster_id)) query.cluster_id = args.cluster_id;
    data = await client.list('/v1/models', query);
  } else if (action === 'list_model_instances') {
    const query = { perPage };
    if (Number.isInteger(args.model_id)) query.model_id = args.model_id;
    data = await client.list('/v1/model-instances', query);
  } else if (action === 'get_usage') {
    data = await client.list('/v2/clusters', { perPage });
  } else {
    throw new GpuStackError('INVALID_ARGS', `Unsupported GPUStack inspect action: ${action}`);
  }

  audit.append({ tool: 'gpustack_cluster_inspect', method: 'GET', path: action, ok: true });
  await audit.flush();
  const scan = sanitizeUntrustedText(JSON.stringify(data ?? ''), { field: `gpustack.${action}`, maxLength: 32768 });

  return {
    ok: true,
    action,
    data,
    prompt_injection_flags: scan.flags,
  };
}

async function handleModelSpecAndDeploy(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      result: {
        ready: true,
        supported_actions: ['validate_spec', 'deploy_model', 'scale_model'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  if (!['validate_spec', 'deploy_model', 'scale_model'].includes(action)) {
    throw new GpuStackError('INVALID_ARGS', `Unsupported GPUStack deploy action: ${action}`);
  }

  if (args.base_url !== undefined && String(args.base_url).trim()) {
    normalizeBaseUrl(String(args.base_url).trim());
  }

  const rawSpec = args.spec && typeof args.spec === 'object' ? args.spec : {};
  const normalizedSpec = buildModelSpec(rawSpec, { requireSource: action === 'deploy_model' });

  if (action === 'validate_spec') {
    return {
      ok: true,
      action,
      result: { valid: true, spec: normalizedSpec },
      prompt_injection_flags: [],
    };
  }

  const allowWrites = args.allow_writes === true;
  const { settings, client, audit } = await buildGpuStackContext(args, ctx.dataDir, { allowWrites });
  requireScope(settings, action === 'deploy_model' ? 'deploy' : 'update');

  let resp;
  if (action === 'deploy_model') {
    resp = await client.request({ method: 'POST', api: 'inference', path: '/v1/models', body: normalizedSpec });
  } else {
    const modelId = rawSpec.model_id ?? rawSpec.id;
    if (!Number.isInteger(modelId) || modelId < 1) {
      throw new GpuStackError('INVALID_ARGS', 'spec.model_id (positive integer) is required for scale_model.');
    }
    resp = await client.request({
      method: 'PUT',
      api: 'inference',
      path: `/v1/models/${modelId}`,
      body: normalizedSpec,
    });
  }

  audit.append({ tool: 'gpustack_model_spec_and_deploy', method: 'POST', path: action, ok: true });
  await audit.flush();
  return {
    ok: true,
    action,
    result: resp.json ?? { status: resp.status },
    prompt_injection_flags: sanitizeUntrustedText(JSON.stringify(resp.json ?? ''), { field: `gpustack.${action}` }).flags,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [inspectSpec, deploySpec] = manifest.tools;
  return [
    {
      name: inspectSpec.name,
      description: inspectSpec.description,
      inputSchema: inspectSpec.input_schema,
      handler: (args, ctx) => handleClusterInspect(args, ctx),
    },
    {
      name: deploySpec.name,
      description: deploySpec.description,
      inputSchema: deploySpec.input_schema,
      handler: (args, ctx) => handleModelSpecAndDeploy(args, ctx),
    },
  ];
}
