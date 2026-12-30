import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  AlertmanagerClient,
  LokiClient,
  ObservabilityClientError,
  PrometheusClient,
  TraceClient,
  normalizeAlertmanagerWebhook,
} from './core/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolveAuth(args = {}) {
  const orgId = args.org_id || process.env.OBS_ORG_ID || undefined;
  const bearerToken = process.env.OBS_BEARER_TOKEN || undefined;
  const basicUser = process.env.OBS_BASIC_USER || undefined;
  const basicPass = process.env.OBS_BASIC_PASS || undefined;
  const apiKey = process.env.OBS_API_KEY || undefined;
  const authHeader = process.env.OBS_AUTH_HEADER || undefined;

  if (bearerToken) return { authType: 'bearer', bearerToken, orgId };
  if (basicUser && basicPass) return { authType: 'basic', username: basicUser, password: basicPass, orgId };
  if (apiKey) return { authType: 'api-key', apiKey, authHeader, orgId };
  return { authType: 'none', orgId };
}

function scanPayloadForPromptInjection(data, fieldPrefix = 'response') {
  const flags = [];
  const sample = typeof data === 'string' ? data : JSON.stringify(data ?? '');
  const scan = sanitizeUntrustedText(sample, { field: fieldPrefix, maxLength: 32768 });
  if (scan.flagged) flags.push(...scan.flags);
  return flags;
}

async function handleObservabilityQuery(args = {}) {
  // Support stateless empty readiness probe (e.g. offline MCP smoke with {})
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      backend: 'readiness_probe',
      data: {
        ready: true,
        supported_backends: ['prometheus', 'loki', 'tempo_jaeger', 'alertmanager'],
        supported_actions: ['query_instant', 'query_range', 'get_trace', 'search_traces', 'list_alerts'],
      },
      prompt_injection_flags: [],
    };
  }

  const backend = String(args.backend ?? '').trim();
  const endpoint = String(args.endpoint ?? '').trim();
  const action = String(args.action ?? '').trim();
  const timeoutMs = args.timeout_ms !== undefined ? args.timeout_ms : undefined;
  const auth = resolveAuth(args);

  if (!['prometheus', 'loki', 'tempo_jaeger', 'alertmanager'].includes(backend)) {
    throw new ObservabilityClientError(`Unsupported backend: ${backend || '(empty)'}`, 400, 'invalid_backend');
  }
  if (!action) {
    throw new ObservabilityClientError('action is required', 400, 'invalid_action');
  }

  let data;
  if (backend === 'prometheus') {
    const client = new PrometheusClient({ baseUrl: endpoint, auth, timeoutMs });
    if (action === 'query_instant') {
      data = await client.queryInstant(args.query, args.start, { timeoutMs });
    } else if (action === 'query_range') {
      const endVal = args.end !== undefined ? args.end : Math.floor(Date.now() / 1000);
      const startVal = args.start !== undefined ? args.start : (typeof endVal === 'number' ? endVal - 1800 : endVal);
      data = await client.queryRange(args.query, startVal, endVal, args.step ?? '60s', { timeoutMs });
    } else {
      throw new ObservabilityClientError(`Unsupported Prometheus action: ${action}`, 400, 'invalid_action');
    }
  } else if (backend === 'loki') {
    const client = new LokiClient({ baseUrl: endpoint, auth, timeoutMs });
    if (action === 'query_range' || action === 'query_instant') {
      const nowNs = BigInt(Date.now()) * 1000000n;
      const startNs = args.start !== undefined ? args.start : (nowNs - 1800000000000n).toString();
      const endNs = args.end !== undefined ? args.end : nowNs.toString();
      data = await client.queryLogs(args.query, startNs, endNs, args.limit ?? 100, { timeoutMs });
    } else {
      throw new ObservabilityClientError(`Unsupported Loki action: ${action}`, 400, 'invalid_action');
    }
  } else if (backend === 'tempo_jaeger') {
    const client = new TraceClient({ baseUrl: endpoint, auth, timeoutMs });
    if (action === 'get_trace') {
      if (!args.trace_id || !String(args.trace_id).trim()) {
        throw new ObservabilityClientError('trace_id is required for get_trace', 400, 'invalid_argument');
      }
      data = await client.queryTraces({ traceId: String(args.trace_id), limit: args.limit ?? 20 }, { timeoutMs });
    } else if (action === 'search_traces') {
      data = await client.queryTraces(
        {
          service: args.query || args.service,
          limit: args.limit ?? 20,
          startMs: typeof args.start === 'number' ? args.start : undefined,
          endMs: typeof args.end === 'number' ? args.end : undefined,
        },
        { timeoutMs }
      );
    } else {
      throw new ObservabilityClientError(`Unsupported trace action: ${action}`, 400, 'invalid_action');
    }
  } else if (backend === 'alertmanager') {
    if (action === 'list_alerts') {
      const client = new AlertmanagerClient({ baseUrl: endpoint, auth, timeoutMs });
      data = await client.listAlerts({ limit: args.limit ?? 100 }, { timeoutMs });
    } else {
      throw new ObservabilityClientError(`Unsupported Alertmanager action: ${action}`, 400, 'invalid_action');
    }
  }

  return {
    ok: true,
    backend,
    action,
    data,
    prompt_injection_flags: scanPayloadForPromptInjection(data, `${backend}.${action}`),
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const toolSpec = manifest.tools[0];
  return [
    {
      name: toolSpec.name,
      description: toolSpec.description,
      inputSchema: toolSpec.input_schema,
      handler: (args, ctx) => handleObservabilityQuery(args, ctx),
    },
  ];
}

export { normalizeAlertmanagerWebhook };
