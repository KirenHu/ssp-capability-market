/**
 * url-safety: normalize schemes of external Gitea URLs in plugin responses.
 * Handles mixed content when host is HTTPS and Gitea is HTTP.
 */

export function normalizeExternalUrl(url = '', { baseUrl = '', hostProtocol = '' } = {}) {
  const text = String(url || '')
  try {
    const parsed = new URL(text, 'http://placeholder.invalid')
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return text
    const hostHttps = String(hostProtocol || '').toLowerCase() === 'https:' || String(hostProtocol || '').toLowerCase() === 'https'
    if (hostHttps && parsed.protocol === 'http:') {
      // upgrade only if URL belongs to our Gitea baseUrl
      const base = String(baseUrl || '').replace(/^https?:\/\//, '')
      const host = parsed.host
      if (base && host && host.endsWith(base.replace(/^www\./, ''))) {
        parsed.protocol = 'https:'
      }
    }
    return parsed.toString()
  } catch {
    return text
  }
}
