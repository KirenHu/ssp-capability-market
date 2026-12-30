/**
 * ssp-mineru configuration defaults and validation (host-neutral, zero external deps).
 * @module ssp-mineru/config
 */

/**
 * Unwrap one value or getter reference.
 * @param {unknown} value
 * @returns {unknown}
 */
export function unwrapField(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

/**
 * Project config into plain detached values.
 * @param {object} [config]
 * @returns {object}
 */
export function plainConfig(config) {
  const out = {};
  for (const [key, value] of Object.entries(config ?? {})) out[key] = unwrapField(value);
  return out;
}

/** Supported MinerU document languages. */
export const LANGUAGE_VALUES = Object.freeze([
  'ch', 'ch_server', 'en', 'japan', 'korean', 'chinese_cht',
  'ta', 'te', 'ka', 'el', 'th',
  'latin', 'arabic', 'cyrillic', 'east_slavic', 'devanagari',
]);

/** Precision-API model versions. */
export const MODEL_VERSION_VALUES = Object.freeze(['pipeline', 'vlm', 'MinerU-HTML']);

/** API-mode selection. 'auto' resolves token present -> precision, absent -> agent. */
export const MODE_VALUES = Object.freeze(['auto', 'precision', 'agent']);

/** Extra export formats the precision API can add to the result zip. */
export const EXTRA_FORMAT_VALUES = Object.freeze(['docx', 'html', 'latex']);

/** Exposure strategy values. */
export const EXPOSE_MODE_VALUES = Object.freeze(['progressive', 'always']);

/** File extensions MinerU accepts (precision). */
export const SUPPORTED_EXTENSIONS = Object.freeze([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx',
  '.png', '.jpg', '.jpeg', '.jp2', '.webp', '.gif', '.bmp', '.html', '.htm',
]);

/** Extensions the Agent lightweight API rejects (HTML is precision-only). */
export const AGENT_UNSUPPORTED_EXTENSIONS = Object.freeze(['.html', '.htm', '.doc', '.ppt', '.xls']);

export const DEFAULTS = Object.freeze({
  apiBaseUrl: 'https://mineru.net',
  /** Environment credential reference name holding the MinerU token. */
  tokenCredential: 'MINERU_API_TOKEN',
  /** auto | precision | agent */
  mode: 'auto',
  /** Precision model: pipeline | vlm | MinerU-HTML. HTML sources force MinerU-HTML. */
  modelVersion: 'vlm',
  language: 'ch',
  enableTable: true,
  enableFormula: true,
  isOcr: false,
  /** Precision-only extra exports: docx | html | latex. */
  extraFormats: [],
  exposeMode: 'progressive',
  /** Artifact root directory name under the tenant --data sandbox. */
  artifactRootName: '.ssp-mineru',
  pollIntervalMs: 3000,
  pollJitterMs: 500,
  timeoutMs: 600000,
  maxFileBytes: 0,
  inlineMarkdownBytes: 12000,
  artifactUrlTtlSec: 86400,
  submitRatePerMin: 40,
  pollRatePerMin: 900,
  dailySubmitLimit: 5000,
  userAgent: 'ssp-mineru/1.0',
});

/**
 * Validate one resolved config section.
 * @param {object} value resolved section
 * @throws {Error} when the section is unusable
 */
export function validateConfig(value) {
  const err = (msg) => { throw new Error('ssp-mineru config: ' + msg); };
  if (!MODE_VALUES.includes(value.mode)) err('mode must be one of ' + MODE_VALUES.join('|'));
  if (!MODEL_VERSION_VALUES.includes(value.modelVersion)) err('modelVersion must be one of ' + MODEL_VERSION_VALUES.join('|'));
  if (!LANGUAGE_VALUES.includes(value.language)) err('language must be one of ' + LANGUAGE_VALUES.join('|'));
  if (!EXPOSE_MODE_VALUES.includes(value.exposeMode)) err('exposeMode must be one of ' + EXPOSE_MODE_VALUES.join('|'));
  for (const f of value.extraFormats) {
    if (!EXTRA_FORMAT_VALUES.includes(f)) err('extraFormats may only contain ' + EXTRA_FORMAT_VALUES.join('|'));
  }
  if (!/^https?:\/\//i.test(value.apiBaseUrl ?? '')) err('apiBaseUrl must be an http(s) URL');
  const integerIn = (name, v, min, max) => {
    if (!Number.isInteger(v) || v < min || v > max) err(name + ' must be an integer in [' + min + ', ' + max + ']');
  };
  integerIn('pollIntervalMs', value.pollIntervalMs, 50, 60000);
  integerIn('pollJitterMs', value.pollJitterMs, 0, 10000);
  integerIn('timeoutMs', value.timeoutMs, 1000, 3600000);
  integerIn('maxFileBytes', value.maxFileBytes, 0, 512 * 1024 * 1024);
  integerIn('inlineMarkdownBytes', value.inlineMarkdownBytes, 256, 1024 * 1024);
  integerIn('artifactUrlTtlSec', value.artifactUrlTtlSec, 60, 30 * 24 * 3600);
  integerIn('submitRatePerMin', value.submitRatePerMin, 1, 60);
  integerIn('pollRatePerMin', value.pollRatePerMin, 10, 1000);
  integerIn('dailySubmitLimit', value.dailySubmitLimit, 1, 100000);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.tokenCredential ?? '')) err('tokenCredential must be a POSIX-shell-shaped reference name');
  const root = value.artifactRootName ?? '';
  if (!root || root.includes('/') || root.includes('\\') || root === '.' || root === '..') err('artifactRootName must be a single directory name');
  return value;
}

/** Merged defaults + overrides. */
export function resolveLoadConfig(config) {
  const value = { ...DEFAULTS, ...(config ?? {}) };
  validateConfig(value);
  return value;
}
