import { join } from 'node:path';

export const DEFAULT_CLIENT_FILE = 'google-oauth-client.json';
export const DEFAULT_TOKEN_FILE = 'google-tokens.json';

export function resolveDataRoot(dataDir, env = process.env) {
  const root = String(dataDir || env?.SSP_DATA_DIR || '').trim();
  if (!root) throw new Error('SSP tenant --data directory is required');
  return root;
}

export function resolvePluginPaths(config = {}, env = process.env) {
  const dataRoot = resolveDataRoot(config.dataDir, env);
  return {
    dataRoot,
    clientSecretFile: config.clientSecretFile || join(dataRoot, DEFAULT_CLIENT_FILE),
    tokenFile: config.tokenFile || join(dataRoot, DEFAULT_TOKEN_FILE),
  };
}

export function detectSystemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function resolveDefaultTimeZone(configured, systemTimeZone = detectSystemTimeZone) {
  const candidate = typeof configured === 'string' && configured.trim() ? configured.trim() : systemTimeZone();
  return candidate || 'UTC';
}
