export const API_KEY_MISSING_MESSAGE =
  '未配置风鸟 API Key：请通过环境变量 RISKBIRD_API_KEY 或 FENGNIAO_API_KEY 注入。';

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

export function maskKey(key) {
  const clean = nonEmptyText(key);
  if (clean === '') return '';
  if (clean.length <= 8) return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

export function redactSecret(text, secret) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const clean = nonEmptyText(secret);
  let out = raw;
  if (clean !== '') {
    out = out.split(clean).join('***REDACTED***');
    out = out.split(encodeURIComponent(clean)).join('***REDACTED***');
  }
  return out.replace(/(apikey=)[^&\s]+/gi, '$1***REDACTED***');
}

export async function resolveApiKey(_ctx, config = {}) {
  const direct = nonEmptyText(config.apiKey);
  if (direct !== '') return { key: direct, source: 'config' };
  const envKey = nonEmptyText(process.env.RISKBIRD_API_KEY) || nonEmptyText(process.env.FENGNIAO_API_KEY);
  if (envKey !== '') return { key: envKey, source: 'env' };
  return { key: '', source: 'none' };
}

export async function hasFileCredential() {
  return false;
}

export async function keyStatus(_ctx, config = {}) {
  const { key, source } = await resolveApiKey(null, config);
  return { ok: true, configured: key !== '', source, hint: maskKey(key), baseUrl: config.baseUrl };
}

export async function writeApiKey() {
  const err = new Error('无头服务不支持持久化写入 API Key，请通过环境变量 RISKBIRD_API_KEY 注入。');
  err.statusCode = 501;
  throw err;
}
