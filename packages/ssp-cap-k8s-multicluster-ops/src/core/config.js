/**
 * Pure SSP configuration defaults and normalizer for Kubernetes multicluster inspection.
 * Zero host SDK dependencies; read-only by default (allowMutations: false, allowExec: false).
 */
export const DEFAULT_SETTINGS = Object.freeze({
  connectionName: '',
  kubeconfig: '',
  context: '',
  kubectlPath: '',
  namespace: '',
  allowMutations: false,
  allowExec: false,
  timeoutSeconds: 30,
  maxOutputBytes: 65536,
});

export const MIN_TIMEOUT_SECONDS = 5;
export const MAX_TIMEOUT_SECONDS = 300;
export const MIN_OUTPUT_BYTES = 4096;
export const MAX_OUTPUT_BYTES = 262144;

export function readValue(config, key) {
  const value = config?.[key];
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get();
  }
  return value;
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function integer(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

export function normalizeSettings(config = {}) {
  const allowMutations = readValue(config, 'allowMutations');
  const allowExec = readValue(config, 'allowExec');
  return {
    connectionName: text(readValue(config, 'connectionName')),
    kubeconfig: text(readValue(config, 'kubeconfig')),
    context: text(readValue(config, 'context')),
    kubectlPath: text(readValue(config, 'kubectlPath')),
    namespace: text(readValue(config, 'namespace')),
    allowMutations: allowMutations === true,
    allowExec: allowExec === true,
    timeoutSeconds: integer(
      readValue(config, 'timeoutSeconds'),
      DEFAULT_SETTINGS.timeoutSeconds,
      MIN_TIMEOUT_SECONDS,
      MAX_TIMEOUT_SECONDS
    ),
    maxOutputBytes: integer(
      readValue(config, 'maxOutputBytes'),
      DEFAULT_SETTINGS.maxOutputBytes,
      MIN_OUTPUT_BYTES,
      MAX_OUTPUT_BYTES
    ),
  };
}

export const settingsOf = normalizeSettings;
