import { redactToken, maskCredentials } from './conventions.js';

export class GitcodeApiError extends Error {
  constructor(status, payload) {
    super(payload?.error_message ?? `GitCode API returned ${status}`);
    this.name = 'GitcodeApiError';
    this.status = status;
    this.code = payload?.error_code || `HTTP_${status}`;
    this.codeName = payload?.error_code_name;
    this.traceId = payload?.trace_id;
    this.payload = payload;
    this.retryable = status === 429 || status >= 500;
  }
}

export function validateGitcodeApiBase(raw) {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid GitCode API base URL: ${v}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) GitCode API base URL: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return v;
}

export async function gitcodeRequest({ method = 'GET', path, token = null, body, signal, apiBase, fetchImpl = fetch }) {
  const safeBase = validateGitcodeApiBase(apiBase);
  const headers = { Accept: 'application/json' };
  if (token !== null && token !== '') headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetchImpl(`${safeBase}${path}`, {
    method,
    headers,
    body: payload,
    signal: signal ?? AbortSignal.timeout(30000),
  });
  let json = null;
  const text = await res.text().catch(() => '');
  if (text !== '') {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  if (!res.ok) {
    const rawErr = (json && typeof json === 'object' && typeof json.error_message === 'string' && json.error_message !== '')
      ? json
      : { error_message: text.length > 300 ? `${text.slice(0, 300)}…` : (text || `HTTP ${res.status}`) };
    const safeErr = maskCredentials(redactToken(rawErr, token));
    throw new GitcodeApiError(res.status, safeErr);
  }
  return { status: res.status, json };
}

export async function readWithAuthFallback({ path, tokenState, signal, apiBase, fetchImpl, onTokenStale }) {
  if (tokenState !== null && tokenState.valid) {
    return { ...(await gitcodeRequest({ path, token: tokenState.token, signal, apiBase, fetchImpl })), auth: 'bearer' };
  }
  const r = await gitcodeRequest({ path, signal, apiBase, fetchImpl });
  return { ...r, auth: 'anonymous' };
}
