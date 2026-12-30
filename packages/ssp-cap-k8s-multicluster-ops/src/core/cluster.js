/**
 * Read-only cluster diagnostics for SSP Kubernetes multicluster operations.
 */
import { normalizeSettings } from './config.js';
import { KubeError, hintForError } from './errors.js';
import { formatKubectlResult, resolveKubeconfig, resolveKubectl, runKubectl } from './kubectl.js';
import { validateNamespaceValue } from './validate.js';

const NODE_JSON_LIMIT = 4 * 1024 * 1024;
const MAX_ROWS = 250;

async function attempt(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return {
      ok: false,
      error: error?.message ?? String(error),
      hint: error?.hint ?? hintForError(error?.message ?? String(error)),
      code: error?.code ?? 'K8S_ERROR',
    };
  }
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new KubeError(`Could not parse ${label} JSON returned by kubectl: ${error.message}`, { code: 'KUBECTL_INVALID_JSON' });
  }
}

export function summariseNodes(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const nodes = items.map((node) => {
    const labels = node.metadata?.labels ?? {};
    const roles = Object.keys(labels)
      .filter((key) => key.startsWith('node-role.kubernetes.io/'))
      .map((key) => key.slice('node-role.kubernetes.io/'.length))
      .filter(Boolean);
    const readyCondition = Array.isArray(node.status?.conditions)
      ? node.status.conditions.find((condition) => condition.type === 'Ready')
      : undefined;
    const addresses = Array.isArray(node.status?.addresses) ? node.status.addresses : [];
    return {
      name: node.metadata?.name ?? '(unnamed)',
      ready: readyCondition?.status === 'True',
      roles: roles.length > 0 ? roles : ['<none>'],
      version: node.status?.nodeInfo?.kubeletVersion ?? '',
      internalIP: addresses.find((address) => address.type === 'InternalIP')?.address ?? '',
      cpu: node.status?.capacity?.cpu ?? '',
      memory: node.status?.capacity?.memory ?? '',
      createdAt: node.metadata?.creationTimestamp ?? null,
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
  return {
    total: nodes.length,
    ready: nodes.filter((node) => node.ready).length,
    items: nodes.slice(0, MAX_ROWS),
    truncated: nodes.length > MAX_ROWS,
  };
}

export async function inspectConnection(config, options = {}) {
  const settings = normalizeSettings(config);
  const status = {
    checkedAt: new Date().toISOString(),
    ok: false,
    kubectl: { ok: false },
    kubeconfig: { ok: false, path: null, source: null },
    context: { configured: settings.context || null, effective: null, items: [] },
    cluster: { name: null, server: null, serverVersion: null, clientVersion: null },
    nodes: { total: 0, ready: 0, items: [], truncated: false },
    settings: {
      namespace: settings.namespace || null,
      allowMutations: settings.allowMutations,
      allowExec: settings.allowExec,
      timeoutSeconds: settings.timeoutSeconds,
      maxOutputBytes: settings.maxOutputBytes,
    },
    error: null,
    hint: null,
  };

  try {
    const executable = resolveKubectl(settings, options.sandbox);
    status.kubectl = { ok: true, path: executable.path, source: executable.source };
  } catch (error) {
    status.kubectl = { ok: false, error: error.message, code: error.code };
    status.error = error.message;
    status.hint = error.hint;
    return status;
  }
  try {
    const kubeconfig = resolveKubeconfig(settings, options.sandbox);
    status.kubeconfig = { ok: true, path: kubeconfig.path, source: kubeconfig.source };
  } catch (error) {
    status.kubeconfig = { ok: false, error: error.message, code: error.code, source: null, path: null };
    status.error = error.message;
    status.hint = error.hint;
    return status;
  }

  const read = (args, extra = {}) => runKubectl(settings, args, {
    timeoutSeconds: extra.timeoutSeconds ?? Math.min(settings.timeoutSeconds, 20),
    maxOutputBytes: extra.maxOutputBytes ?? 65536,
    signal: options.signal,
    sandbox: options.sandbox,
  });

  const [versionResult, nodesResult] = await Promise.all([
    attempt(read(['version', '--output', 'json'], { maxOutputBytes: 131072 })),
    attempt(read(['get', 'nodes', '-o', 'json'], { maxOutputBytes: NODE_JSON_LIMIT })),
  ]);

  if (versionResult.ok) {
    try {
      const version = parseJson(versionResult.value.stdout, 'version');
      status.cluster.serverVersion = version.serverVersion?.gitVersion ?? null;
      status.cluster.clientVersion = version.clientVersion?.gitVersion ?? null;
      status.ok = Boolean(status.cluster.serverVersion);
    } catch (error) {
      status.error = error.message;
    }
  } else {
    status.error = versionResult.error;
    status.hint = versionResult.hint;
  }
  if (nodesResult.ok) {
    try {
      status.nodes = summariseNodes(parseJson(nodesResult.value.stdout, 'nodes'));
    } catch (error) {
      status.nodes = { total: 0, ready: 0, items: [], truncated: false, error: error.message };
    }
  } else {
    status.nodes = { total: 0, ready: 0, items: [], truncated: false, error: nodesResult.error, hint: nodesResult.hint };
  }
  return status;
}

export async function readPodLogs(config, options) {
  const settings = normalizeSettings(config);
  const args = ['logs', options.pod, '--tail', String(options.tailLines), '--timestamps'];
  const namespace = validateNamespaceValue(options.namespace || settings.namespace);
  if (namespace) args.push('--namespace', namespace);
  if (options.container) args.push('--container', options.container);
  if (options.previous) args.push('--previous');
  const result = await runKubectl(settings, args, {
    timeoutSeconds: settings.timeoutSeconds,
    maxOutputBytes: settings.maxOutputBytes,
    truncate: 'tail',
    signal: options.signal,
    sandbox: options.sandbox,
  });
  return { text: formatKubectlResult(result), result };
}
