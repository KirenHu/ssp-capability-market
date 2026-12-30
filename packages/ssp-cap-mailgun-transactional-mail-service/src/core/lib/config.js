/**
 * Configuration for the Mailgun API client (zero external dependencies).
 */
export const REGIONS = ['us', 'eu'];
export const API_KEY_REF = 'MAILGUN_API_KEY';

export function apiBase(region, override = '') {
  const ov = String(override ?? '').trim().replace(/\/+$/, '');
  if (ov) {
    let u;
    try { u = new URL(ov); } catch { throw Object.assign(new Error(`Invalid Mailgun api_base: ${ov}`), { code: 'E_INVALID_URL' }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw Object.assign(new Error(`Rejected non-HTTP(S) Mailgun api_base: ${u.protocol}`), { code: 'E_INVALID_URL' });
    }
    return ov;
  }
  return region === 'eu' ? 'https://api.eu.mailgun.net/v3' : 'https://api.mailgun.net/v3';
}

export function readConfig(raw) {
  const region = REGIONS.includes(raw?.region) ? raw.region : 'us';
  return {
    domain: typeof raw?.domain === 'string' ? raw.domain.trim() : '',
    region,
    apiBaseOverride: typeof raw?.apiBaseOverride === 'string' ? raw.apiBaseOverride.trim() : '',
    from: typeof raw?.from === 'string' ? raw.from.trim() : '',
    senderName: typeof raw?.senderName === 'string' ? raw.senderName.trim() : '',
    apiKeyRef: typeof raw?.apiKeyRef === 'string' && raw.apiKeyRef.trim() !== '' ? raw.apiKeyRef.trim() : API_KEY_REF,
  };
}
