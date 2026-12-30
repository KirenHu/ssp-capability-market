/** Error types, secret redaction, and actionable hints for kubectl failures. */

export class KubeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'KubeError';
    this.code = details.code ?? 'K8S_ERROR';
    this.exitCode = details.exitCode ?? null;
    this.stderr = details.stderr ?? '';
    this.stdout = details.stdout ?? '';
    this.hint = details.hint;
  }
}

export function redactKubeSecrets(text) {
  let out = String(text ?? '');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]{4,}/gi, 'Basic [REDACTED]');
  out = out.replace(/(Authorization\s*[:=]\s*)\S+(?:\s+\S+)?/gi, '$1[REDACTED]');
  out = out.replace(/(--token(?:=|\s+))\S+/gi, '$1[REDACTED]');
  out = out.replace(/(token\s*:\s*)\S+/gi, '$1[REDACTED]');
  out = out.replace(/(client-key-data\s*:\s*)\S+/gi, '$1[REDACTED]');
  return out;
}

const HINTS = [
  {
    test: /Unable to connect to the server|dial tcp|connection refused|connection to the server .*was refused|i\/o timeout|context deadline exceeded|no route to host|TLS handshake timeout|net\/http: TLS handshake timeout|Client\.Timeout/i,
    hint: 'The Kubernetes API server is unreachable. Check the kubeconfig server address, network access, and cluster availability.',
  },
  {
    test: /x509:|certificate signed by unknown authority|certificate is valid for|tls: failed to verify certificate/i,
    hint: 'TLS verification failed. Check that the kubeconfig certificate-authority data matches the API server.',
  },
  {
    test: /error loading config file|invalid configuration|no configuration has been provided|unable to load config|kubeconfig.*not.*found|no such file or directory.*config/i,
    hint: 'The kubeconfig could not be loaded. Verify the kubeconfig path inside --data and file permissions.',
  },
  {
    test: /context ["']?[^"']+["']? does not exist|no context exists|context was not found/i,
    hint: 'The configured context does not exist in this kubeconfig. Verify the context name.',
  },
  {
    test: /getting credentials|exec: executable .* not found|no Auth Provider found|Unable to authenticate the request|token has expired|The provided credentials/i,
    hint: 'Authentication or credential refresh failed. Refresh the tenant kubeconfig credentials and retry.',
  },
  {
    test: /You must be logged in to the server|Unauthorized|anonymous.*forbidden/i,
    hint: 'The kubeconfig identity was rejected by the API server (401 Unauthorized). Verify the client certificate or token.',
  },
  {
    test: /is forbidden|Forbidden|cannot .* at the cluster scope|cannot .* in the namespace/i,
    hint: 'The kubeconfig identity lacks RBAC permission (403 Forbidden). Check Role/RoleBinding or ClusterRoleBinding.',
  },
  {
    test: /no matches for kind|the server doesn't have a resource type|the server could not find the requested resource/i,
    hint: 'The resource type, CRD, or API path may not exist on this cluster.',
  },
  {
    test: /Metrics API not available|metrics\.k8s\.io.*unable|the server is currently unable to handle the request.*metrics/i,
    hint: 'The Metrics API is unavailable. Install or repair metrics-server.',
  },
  {
    test: /unknown flag|flag provided but not defined|unknown shorthand flag/i,
    hint: 'kubectl rejected an argument. Check the kubectl version and command flags.',
  },
  {
    test: /timed out waiting for the condition|error: timed out waiting/i,
    hint: 'The requested condition was not met before the timeout.',
  },
];

export function hintForError(text) {
  for (const { test, hint } of HINTS) {
    if (test.test(text)) return hint;
  }
  return undefined;
}

export function clipErrorText(text, maxChars = 8000) {
  const cleaned = redactKubeSecrets(String(text ?? '')).replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n… [error output truncated]`;
}

export function kubectlFailure(result) {
  const stderr = clipErrorText(result.stderr ?? '');
  const stdout = clipErrorText(result.stdout ?? '');
  if (result.timedOut) {
    const seconds = result.timeoutSeconds ?? 30;
    return new KubeError(
      `kubectl did not finish within ${seconds}s and was stopped. Reduce the request size or increase timeoutSeconds.`,
      { code: 'KUBECTL_TIMEOUT' }
    );
  }
  const detail = stderr || stdout || (result.exitCode === null ? 'kubectl did not return an exit code.' : `kubectl exited with status ${result.exitCode}.`);
  const hint = hintForError(`${stderr}\n${stdout}`);
  const message = hint ? `${detail}\nHint: ${hint}` : detail;
  return new KubeError(message, {
    code: 'KUBECTL_FAILED',
    exitCode: result.exitCode ?? null,
    stderr,
    stdout,
    hint,
  });
}
