/**
 * Credential resolution for Mailgun API keys (strictly env/param driven).
 */
export const API_KEY_REF = 'MAILGUN_API_KEY';

export async function resolveApiKey(_ctx, ref = API_KEY_REF) {
  const key = String(process.env[ref || API_KEY_REF] || process.env.MAILGUN_API_KEY || '').trim();
  if (!key) {
    throw Object.assign(new Error(`Mailgun API key env "${ref || API_KEY_REF}" is not configured`), { code: 'E_AUTH_MISSING' });
  }
  return { value: key, source: 'env' };
}

export async function readAccountKey() { return ''; }
export async function writeAccountKey() { throw new Error('Persistent credential writes are disabled in stateless SSP mode'); }
export async function deleteAccountKey() { return false; }
