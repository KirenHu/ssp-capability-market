/**
 * The bounded HTTP client used for metadata lookups.
 *
 * - HTTPS only, exact-host allowlist, no credentials in the URL, no custom port.
 * - Redirects are followed manually: every hop resolves and re-validates the
 *   target, so an allowlisted host cannot bounce the client to an internal one.
 * - Per-request deadline, per-host minimum interval, bounded retries on 429/503.
 *
 * The `fetch` implementation is injectable, so every test runs without network.
 *
 * @module ssp-cite-verify/http
 */
/** The hosts this plugin is allowed to talk to. */
export const ALLOWED_HOSTS = [
    'api.crossref.org',
    'api.openalex.org',
    'eutils.ncbi.nlm.nih.gov',
    'export.arxiv.org',
];
/** A transport-level failure (never a "citation is wrong" verdict). */
export class CiteNetworkError extends Error {
    /** The stable code. */
    code;
    /** The HTTP status, when the failure was an HTTP response. */
    status;
    constructor(code, message, status) {
        super(message);
        this.name = 'CiteNetworkError';
        this.code = code;
        this.status = status;
    }
}
/** Validate a URL against the allowlist. */
export function assertAllowed(url, allowedHosts = ALLOWED_HOSTS) {
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        throw new CiteNetworkError('invalid_url', `not a valid URL: ${url}`);
    }
    const hostLower = parsed.hostname.toLowerCase();
    const isLoopback = hostLower === '127.0.0.1' || hostLower === 'localhost';
    if (!allowedHosts.includes(hostLower)) {
        throw new CiteNetworkError('blocked_host', `host ${parsed.hostname} is not on the allowlist`);
    }
    if (parsed.protocol !== 'https:' && !(isLoopback && parsed.protocol === 'http:')) {
        throw new CiteNetworkError('invalid_url', `only https is allowed, got ${parsed.protocol}`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw new CiteNetworkError('invalid_url', 'credentials in the URL are not allowed');
    }
    if (!isLoopback && parsed.port !== '' && parsed.port !== '443') {
        throw new CiteNetworkError('invalid_url', `non-default ports are not allowed (${parsed.port})`);
    }
    return parsed;
}
/** Default sleep. */
const defaultSleep = async (ms) => {
    await new Promise(resolve => setTimeout(resolve, ms));
};
/** True when a response is a redirect. */
function isRedirect(status) {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}
/** Release a response body that will not be consumed before retrying/redirecting. */
async function discardBody(response) {
    try {
        await response.body?.cancel();
    }
    catch {
        // A body that is already closed/locked needs no release.
    }
}
/**
 * Create a bounded HTTP client.
 * @param options - bounds and injection points.
 * @returns the client.
 */
export function createHttpClient(options) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const sleep = options.sleep ?? defaultSleep;
    const now = options.now ?? Date.now;
    const allowed = options.allowedHosts ?? ALLOWED_HOSTS;
    const lastCall = new Map();
    const hostQueues = new Map();
    const throttle = (host) => {
        const previous = hostQueues.get(host) ?? Promise.resolve();
        const current = previous.catch(() => undefined).then(async () => {
            const previousCall = lastCall.get(host);
            if (previousCall !== undefined) {
                const wait = previousCall + options.minIntervalMs - now();
                if (wait > 0)
                    await sleep(wait);
            }
            lastCall.set(host, now());
        });
        hostQueues.set(host, current);
        return current;
    };
    const request = async (url, accept) => {
        let attempt = 0;
        for (;;) {
            let response;
            try {
                response = await fetchImpl(url, {
                    redirect: 'manual',
                    headers: {
                        'user-agent': options.userAgent,
                        ...(accept === undefined ? {} : { accept }),
                    },
                    signal: AbortSignal.timeout(options.timeoutMs),
                });
            }
            catch (error) {
                const name = error.name;
                if (name === 'TimeoutError' || name === 'AbortError') {
                    throw new CiteNetworkError('timeout', `request timed out after ${options.timeoutMs} ms: ${url}`);
                }
                throw new CiteNetworkError('network_error', `network error for ${url}: ${error.message}`);
            }
            if ((response.status === 429 || response.status === 503) && attempt < options.retries) {
                attempt += 1;
                await discardBody(response);
                const retryAfter = Number(response.headers.get('retry-after') ?? '');
                await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 500 * attempt);
                continue;
            }
            return response;
        }
    };
    return {
        async get(url, requestOptions = {}) {
            let current = assertAllowed(url, allowed).toString();
            for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
                const host = new URL(current).hostname.toLowerCase();
                await throttle(host);
                const response = await request(current, requestOptions.accept);
                if (isRedirect(response.status)) {
                    await discardBody(response);
                    const location = response.headers.get('location');
                    if (location === null || location === '') {
                        throw new CiteNetworkError('network_error', `redirect without a Location header from ${current}`, response.status);
                    }
                    const next = new URL(location, current);
                    current = assertAllowed(next.toString(), allowed).toString();
                    continue;
                }
                const body = await response.text();
                if (response.status >= 400) {
                    return { status: response.status, body, url: current, contentType: response.headers.get('content-type') ?? '' };
                }
                return { status: response.status, body, url: current, contentType: response.headers.get('content-type') ?? '' };
            }
            throw new CiteNetworkError('too_many_redirects', `more than ${options.maxRedirects} redirects starting at ${url}`);
        },
    };
}
//# sourceMappingURL=http.js.map