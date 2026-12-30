/**
 * Pure SSP Observability Auth, Secret Redaction & Endpoint URL Validator.
 * Zero host/Vault dependencies.
 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /Basic\s+[A-Za-z0-9+/=]{4,}/gi,
  /(X-Vault-Token\s*[:=]\s*)\S+/gi,
  /((?:DF-API-KEY|X-API-Key|X-Token)\s*[:=]\s*)[^\s,;]+/gi,
  /(Authorization\s*[:=]\s*)\S+(?:\s+\S+)?/gi,
  /\b(?:hvs|hvb|s)\.[A-Za-z0-9._-]{6,}/g,
  /\btkn_[A-Za-z0-9]{8,}\b/g,
  /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
  /([?&](?:access_token|bearer_token|token|password|client_secret|secret|api_key|df_api_key|key)=)[^&\s]+/gi,
];

export class ObservabilityAuthError extends Error {
  constructor(message, statusCode = 400, code = 'observability_auth_error') {
    super(message);
    this.name = 'ObservabilityAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function redactSecrets(input, extraSecrets = []) {
  let text = input instanceof Error ? input.message : String(input ?? 'Unknown error');
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 3) continue;
    text = text.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 3) {
      text = text.split(encoded).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (match, prefix) => {
      if (typeof prefix === 'string' && prefix.length > 0 && match.startsWith(prefix)) {
        if (prefix.startsWith('http')) return `${prefix}[REDACTED]@`;
        return `${prefix}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return text.slice(0, 1000);
}

export function isLoopbackHostname(hostname) {
  const normalized = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function validateEndpointUrl(rawUrl, label = 'URL') {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) throw new ObservabilityAuthError(`${label} must not be empty`, 400, 'invalid_url');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ObservabilityAuthError(`Invalid ${label}: ${redactSecrets(trimmed)}`, 400, 'invalid_url');
  }
  if (parsed.username || parsed.password) {
    throw new ObservabilityAuthError(
      `${label} must not embed userinfo credentials; configure auth instead`,
      400,
      'embedded_credentials_forbidden'
    );
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
    throw new ObservabilityAuthError(
      `${label} must use HTTPS (http:// is only allowed for 127.0.0.1, localhost, or [::1])`,
      400,
      'insecure_url'
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function buildAuthHeaders(auth) {
  const out = {};
  if (auth?.orgId && String(auth.orgId).trim()) {
    const orgId = String(auth.orgId).trim();
    if (/[\r\n\0]/.test(orgId)) {
      throw new ObservabilityAuthError('Invalid org_id header value', 400, 'invalid_org_id');
    }
    out['x-scope-orgid'] = orgId;
  }
  if (!auth || !auth.authType || auth.authType === 'none') return out;
  if (auth.authType === 'bearer') {
    if (!auth.bearerToken?.trim()) {
      throw new ObservabilityAuthError('Missing bearer_token for bearer authentication', 400, 'missing_auth_secret');
    }
    out.authorization = `Bearer ${auth.bearerToken.trim()}`;
    return out;
  }
  if (auth.authType === 'basic') {
    if (!auth.username || auth.password === undefined || auth.password === '') {
      throw new ObservabilityAuthError('Missing username or password for basic authentication', 400, 'missing_auth_secret');
    }
    out.authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64')}`;
    return out;
  }
  if (auth.authType === 'df-api-key') {
    const key = auth.apiKey?.trim() || auth.bearerToken?.trim();
    if (!key) {
      throw new ObservabilityAuthError('Missing api_key for df-api-key authentication', 400, 'missing_auth_secret');
    }
    out['df-api-key'] = key;
    return out;
  }
  if (auth.authType === 'api-key') {
    const key = auth.apiKey?.trim() || auth.bearerToken?.trim();
    if (!key) {
      throw new ObservabilityAuthError('Missing api_key for api-key authentication', 400, 'missing_auth_secret');
    }
    const headerName = (auth.authHeader?.trim() || 'x-api-key').toLowerCase();
    if (!HEADER_NAME_PATTERN.test(headerName)) {
      throw new ObservabilityAuthError('Invalid auth_header name for api-key authentication', 400, 'invalid_auth_header');
    }
    out[headerName] = key;
    return out;
  }
  throw new ObservabilityAuthError(`Unsupported auth_type: ${String(auth.authType)}`, 400, 'invalid_auth_type');
}

export function collectAuthSecrets(auth, extraSecrets = []) {
  const secrets = [];
  for (const item of extraSecrets) {
    if (item && String(item).trim()) secrets.push(String(item).trim());
  }
  if (auth?.bearerToken?.trim()) secrets.push(auth.bearerToken.trim());
  if (auth?.apiKey?.trim()) secrets.push(auth.apiKey.trim());
  if (auth?.password) {
    secrets.push(auth.password);
    if (auth.username) {
      secrets.push(Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64'));
    }
  }
  return secrets;
}
