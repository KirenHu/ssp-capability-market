/**
 * Mailgun account normalization helpers (zero external dependencies).
 */
export const CREDENTIAL_SCOPE = 'ssp-mailgun';

export function slugify(label) {
  return String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

export function uniqueId(base, taken) {
  const used = new Set(taken);
  if (base !== '' && !used.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = base === '' ? 'account-' + index : base + '-' + index;
    if (!used.has(candidate)) return candidate;
  }
}

export function cleanAccount(row) {
  const source = row && typeof row === 'object' ? row : {};
  return {
    id: slugify(source.id ?? ''),
    label: String(source.label ?? '').trim(),
    domain: String(source.domain ?? '').trim(),
    region: source.region === 'eu' ? 'eu' : 'us',
    from: String(source.from ?? '').trim(),
    senderName: String(source.senderName ?? '').trim(),
  };
}

export function credentialKeyFor(id) {
  return `${CREDENTIAL_SCOPE}/${id}`;
}
