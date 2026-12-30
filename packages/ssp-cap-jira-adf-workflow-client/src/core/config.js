/**
 * Pure SSP Jira configuration builder & secret redaction helpers.
 * Supports Jira Cloud (REST API v3, Basic auth) and Data Center (REST API v2, Bearer PAT).
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export class JiraConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'JiraConfigError';
    this.code = code;
  }
}

export function redactJiraSecrets(text, config) {
  let out = String(text ?? '');
  const secrets = [];
  if (config?.rawToken) secrets.push(config.rawToken);
  if (config?.authorization) {
    secrets.push(config.authorization);
    const parts = config.authorization.split(/\s+/);
    if (parts[1]) secrets.push(parts[1]);
  }
  for (const s of secrets) {
    if (s && s.length >= 3) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]{4,}/gi, 'Basic [REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]');
  return out;
}

/**
 * Build a validated Jira connection config from explicit arguments or environment variables.
 * Rejects non-loopback cleartext HTTP to prevent credential exposure.
 */
export function buildJiraConfig({ site, email, token, api } = {}) {
  const rawSite = String(site ?? process.env.JIRA_SITE ?? '').trim();
  const rawEmail = String(email ?? process.env.JIRA_EMAIL ?? '').trim();
  const rawToken = String(token ?? process.env.JIRA_API_TOKEN ?? '').trim();

  if (!rawSite || !rawToken) {
    throw new JiraConfigError(
      'E_JIRA_NOT_CONFIGURED',
      'Jira site URL (site / JIRA_SITE) and API token (JIRA_API_TOKEN) are required.'
    );
  }
  let url;
  try {
    url = new URL(rawSite);
  } catch {
    throw new JiraConfigError('E_INVALID_SITE', `Jira: "${rawSite}" is not a valid site URL.`);
  }
  if (url.username || url.password) {
    throw new JiraConfigError(
      'E_EMBEDDED_CREDENTIALS',
      'Jira: site URL must not embed credentials; pass JIRA_EMAIL / JIRA_API_TOKEN instead.'
    );
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname.toLowerCase()))) {
    throw new JiraConfigError(
      'E_INSECURE_TRANSPORT',
      'Jira: the site URL must use https (cleartext http is permitted only for loopback 127.0.0.1 / localhost).'
    );
  }

  const authorization = rawEmail
    ? `Basic ${Buffer.from(`${rawEmail}:${rawToken}`, 'utf8').toString('base64')}`
    : /^Basic\s/i.test(rawToken)
      ? rawToken
      : `Bearer ${rawToken}`;

  const resolvedApi = api === '2' || api === '3' ? api : rawEmail ? '3' : '2';

  return {
    site: rawSite.replace(/\/+$/, ''),
    authorization,
    rawToken,
    api: resolvedApi,
  };
}

/** REST base for this config: v3 on Cloud (email set), v2 on Data Center (blank email). */
export function apiBase(config) {
  return `${config.site}/rest/api/${config.api ?? '3'}`;
}

/** A 404 hides both a missing issue and rejected credentials; probe /myself when it happens. */
export async function credentialHint(config) {
  try {
    const response = await fetch(`${apiBase(config)}/myself`, {
      headers: { authorization: config.authorization, accept: 'application/json' },
    });
    if (response.status === 401) {
      return ' — Jira rejected the credentials (401 on /myself); verify JIRA_EMAIL and JIRA_API_TOKEN.';
    }
  } catch {}
  return '';
}
