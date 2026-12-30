import { WATCH_DEFAULTS } from './watch/debounce.js';

export const DEFAULT_INCLUDE = ['app/**/*.php', 'route/**/*.php', 'routes/**/*.php', 'config/**/*.php'];
export const DEFAULT_EXCLUDE = [
  'vendor/**', 'node_modules/**', 'runtime/**', 'storage/**', 'public/**', 'tests/**', '*.min.php',
];

const ADAPTERS = new Set(['auto', 'php']);
const INCREMENTAL = new Set(['auto', 'off', 'on', 'shadow']);
const OVERWRITE = new Set(['AUTO_MERGE', 'OVERWRITE_EXISTING']);

function unwrap(value) {
  return value?.get instanceof Function ? value.get() : value;
}

function clampInt(val, fallback, min, max) {
  return Number.isInteger(val) && val >= min && val <= max ? val : fallback;
}

function strArray(val, fallback) {
  if (!Array.isArray(val)) return [...fallback];
  return val.filter((x) => typeof x === 'string' && x.trim().length > 0);
}

export function resolveApifoxToken(config = {}, env = process.env) {
  const fromEnv = env.APIFOX_ACCESS_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, tokenSource: 'environment' };
  const raw = unwrap(config.accessToken);
  const token = typeof raw === 'string' ? raw.trim() : '';
  return token ? { token, tokenSource: 'config' } : {};
}

export function resolvePreviewConfig(config = {}) {
  const adapter = unwrap(config.adapter);
  const inc = unwrap(config.incrementalScan);
  return {
    enabled: unwrap(config.enabled) !== false,
    adapter: ADAPTERS.has(adapter) ? adapter : 'auto',
    include: strArray(unwrap(config.include), DEFAULT_INCLUDE),
    exclude: strArray(unwrap(config.exclude), DEFAULT_EXCLUDE),
    incrementalScan: INCREMENTAL.has(inc) ? inc : 'auto',
  };
}

export function resolveWatchConfig(config = {}) {
  const base = resolvePreviewConfig(config);
  const ow = unwrap(config.overwriteBehavior);
  const watch = unwrap(config.watch) !== false;
  return {
    ...base,
    watch,
    askOnChange: unwrap(config.askOnChange) === true,
    overwriteBehavior: OVERWRITE.has(ow) ? ow : 'AUTO_MERGE',
    watchDebounceMs: clampInt(unwrap(config.watchDebounceMs), WATCH_DEFAULTS.debounceMs, 300, 10_000),
    watchCooldownMs: clampInt(unwrap(config.watchCooldownMs), 45_000, 45_000, 3_600_000),
    watchMaxFiles: clampInt(unwrap(config.watchMaxFiles), 5000, 1, 5000),
    watchEnabled: base.enabled && watch,
  };
}

export function resolveSyncConfig(config = {}, env = process.env) {
  const base = resolvePreviewConfig(config);
  const ow = unwrap(config.overwriteBehavior);
  return {
    ...base,
    overwriteBehavior: OVERWRITE.has(ow) ? ow : 'AUTO_MERGE',
    accessToken: resolveApifoxToken(config, env).token,
  };
}

export function resolveConfig(config = {}, env = process.env) {
  const w = resolveWatchConfig(config);
  return {
    ...w,
    accessToken: resolveApifoxToken(config, env).token,
  };
}

export function describeConfig(config) {
  return {
    enabled: config.enabled,
    configured: Boolean(config.projectId && config.accessToken),
    projectId: config.projectId ?? null,
    ...(config.projectName ? { projectName: config.projectName } : {}),
    ...(config.projectBindingUnavailable ? { projectBindingUnavailable: true } : {}),
    adapter: config.adapter,
  };
}
