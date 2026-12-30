/**
 * GitCode token resolver (strictly env/param driven; zero subprocess probing).
 */
const validationCache = new Map();
const CACHE_LIMIT = 16;

export function invalidateTokenCache(token) {
  validationCache.delete(token);
}

export function resolveToken(env = process.env) {
  const envToken = typeof env?.GITCODE_TOKEN === 'string' ? env.GITCODE_TOKEN.trim() : '';
  if (envToken !== '') return { token: envToken, source: 'env:GITCODE_TOKEN' };
  return null;
}

export async function validateToken(token, { apiBase, expectedLogin, fetchImpl = fetch } = {}) {
  const cached = validationCache.get(token);
  if (cached !== undefined) return cached;
  let result;
  let definitive = true;
  try {
    const res = await fetchImpl(`${apiBase}/user`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status !== 200) {
      result = { ok: false, reason: `/user status ${res.status}` };
    } else {
      const user = await res.json().catch(() => null);
      if (!user || typeof user.login !== 'string' || !user.login) {
        result = { ok: false, reason: '/user missing login field' };
      } else if (expectedLogin !== undefined && user.login !== expectedLogin) {
        result = { ok: false, reason: `/user login mismatch: ${user.login}` };
      } else {
        result = { ok: true, login: user.login };
      }
    }
  } catch (e) {
    definitive = false;
    result = { ok: false, reason: `/user request failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (definitive) {
    if (validationCache.size >= CACHE_LIMIT) validationCache.clear();
    validationCache.set(token, result);
  }
  return result;
}
