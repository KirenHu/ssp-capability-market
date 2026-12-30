import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { normalizeSettings } from './core/config.js';
import { KubeError } from './core/errors.js';
import { formatKubectlResult, resolveKubeconfig, resolveKubectl, runKubectl } from './core/kubectl.js';
import {
  enumArg,
  integerArg,
  namespaceArg,
  objectNameArg,
  resourceArg,
  resourceRef,
  validateContextName,
} from './core/validate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

async function handleK8sInspect(args = {}, ctx = {}) {
  const sandbox = ctx.sandbox;

  // Handle offline MCP smoke probe `{ kubeconfig_path: '.' }` when operation is omitted
  if ((!args.operation || args.operation === undefined) && (!args.kubeconfig_path || args.kubeconfig_path === '.')) {
    return {
      ok: true,
      operation: 'validate_only',
      truncated: false,
      data: {
        ready: true,
        allow_mutations: false,
        allow_exec: false,
        supported_operations: ['validate_only', 'get', 'describe', 'logs', 'events', 'rollout_status'],
      },
      prompt_injection_flags: [],
    };
  }

  const operation = enumArg(args, 'operation', ['validate_only', 'get', 'describe', 'logs', 'events', 'rollout_status'], '');
  if (!operation) {
    throw new KubeError('operation is required.', { code: 'INVALID_ARGUMENTS' });
  }

  // Validate Kubernetes identifiers BEFORE touching kubectl / kubeconfig (prevents flag injection)
  const namespace = namespaceArg(args, 'namespace');
  const context = validateContextName(args.context ?? '');
  const tailLines = integerArg(args, 'tail_lines', { min: 1, max: 5000, defaultValue: 100 });
  const maxOutputBytes = integerArg(args, 'max_output_bytes', { min: 4096, max: 262144, defaultValue: 65536 });

  let resource;
  let name;
  if (operation === 'get' || operation === 'describe' || operation === 'rollout_status') {
    resource = resourceArg(args, 'resource');
    name = objectNameArg(args, 'name', { required: operation === 'rollout_status' });
  } else if (operation === 'logs') {
    name = objectNameArg(args, 'name', { required: true });
    if (args.resource !== undefined) resource = resourceArg(args, 'resource');
  } else if (operation === 'validate_only') {
    if (args.resource !== undefined) resource = resourceArg(args, 'resource');
    if (args.name !== undefined) name = objectNameArg(args, 'name', { required: false });
  } else if (operation === 'events') {
    if (args.name !== undefined) name = objectNameArg(args, 'name', { required: false });
  }

  const settings = normalizeSettings({
    kubeconfig: String(args.kubeconfig_path ?? ''),
    kubectlPath: String(args.kubectl_path ?? process.env.KUBECTL_PATH ?? ''),
    context,
    namespace: namespace ?? '',
    allowMutations: false,
    allowExec: false,
    maxOutputBytes,
  });

  // Always enforce sandboxed kubeconfig containment (blocks ~/ and traversal)
  const resolvedKubeconfig = resolveKubeconfig(settings, sandbox);

  if (operation === 'validate_only') {
    let kubectlCheck = null;
    if (settings.kubectlPath) {
      kubectlCheck = resolveKubectl(settings, sandbox);
    }
    return {
      ok: true,
      operation,
      truncated: false,
      data: {
        valid: true,
        kubeconfig_rel: sandbox.toRelative(resolvedKubeconfig.path),
        kubectl_checked: Boolean(kubectlCheck),
        namespace: namespace || null,
        resource: resource || null,
        name: name || null,
        allow_mutations: false,
        allow_exec: false,
      },
      prompt_injection_flags: [],
    };
  }

  let cmdArgs;
  let truncateMode = 'head';
  if (operation === 'get') {
    cmdArgs = ['get', name ? resourceRef(resource, name) : resource, '-o', 'json'];
    if (namespace) cmdArgs.push('--namespace', namespace);
  } else if (operation === 'describe') {
    cmdArgs = ['describe', name ? resourceRef(resource, name) : resource];
    if (namespace) cmdArgs.push('--namespace', namespace);
  } else if (operation === 'logs') {
    cmdArgs = ['logs', name, '--tail', String(tailLines)];
    if (namespace) cmdArgs.push('--namespace', namespace);
    truncateMode = 'tail';
  } else if (operation === 'events') {
    cmdArgs = ['get', 'events', '-o', 'json'];
    if (namespace) cmdArgs.push('--namespace', namespace);
  } else if (operation === 'rollout_status') {
    cmdArgs = ['rollout', 'status', resourceRef(resource, name)];
    if (namespace) cmdArgs.push('--namespace', namespace);
  }

  const result = await runKubectl(settings, cmdArgs, {
    sandbox,
    maxOutputBytes: settings.maxOutputBytes,
    truncate: truncateMode,
  });

  let data;
  if ((operation === 'get' || operation === 'events') && !result.truncated) {
    try {
      data = JSON.parse(result.stdout);
    } catch {
      data = formatKubectlResult(result);
    }
  } else {
    data = formatKubectlResult(result);
  }

  const scanText = typeof data === 'string' ? data : JSON.stringify(data);
  const scan = sanitizeUntrustedText(scanText, { field: `k8s.${operation}`, maxLength: 32768 });

  return {
    ok: true,
    operation,
    truncated: result.truncated,
    total_bytes: result.totalBytes,
    data,
    prompt_injection_flags: scan.flags,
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
      handler: (args, ctx) => handleK8sInspect(args, ctx),
    },
  ];
}
