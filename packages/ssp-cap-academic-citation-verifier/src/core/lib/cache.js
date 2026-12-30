/**
 * Response cache.
 *
 * Provider responses are cached by `<provider>:<identifier>` so repeated
 * verifications (and `cite_batch` runs) do not hammer the APIs. The cache is
 * best-effort: a read or write failure is a cache miss, never a verification
 * failure. `fresh` bypasses it entirely.
 *
 * @module ssp-cite-verify/cache
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../evidence-store-core/index.js';
/** A TTL-bounded on-disk cache. */
export class ResponseCache {
    #root;
    #ttlMs;
    #now;
    constructor(root, ttlMs, now = Date.now) {
        this.#root = path.resolve(root);
        this.#ttlMs = ttlMs;
        this.#now = now;
    }
    /** Absolute cache directory. */
    get directory() {
        return path.join(this.#root, 'cache');
    }
    /** The file backing one key. */
    #file(key) {
        return path.join(this.directory, `${sha256Hex(key)}.json`);
    }
    /**
     * Read one cached response.
     * @param key - `<provider>:<identifier>`.
     * @returns the entry when present and fresh.
     */
    async get(key) {
        if (this.#ttlMs <= 0)
            return undefined;
        try {
            const parsed = JSON.parse(await readFile(this.#file(key), 'utf8'));
            if (typeof parsed.provider !== 'string'
                || typeof parsed.at !== 'number'
                || !Number.isFinite(parsed.at)
                || typeof parsed.url !== 'string'
                || typeof parsed.status !== 'number'
                || typeof parsed.body !== 'string'
                || typeof parsed.contentType !== 'string')
                return undefined;
            const age = this.#now() - parsed.at;
            if (age < 0 || age > this.#ttlMs)
                return undefined;
            return parsed;
        }
        catch {
            return undefined;
        }
    }
    /**
     * Store one response (best effort).
     * @param key - `<provider>:<identifier>`.
     * @param entry - the response.
     */
    async put(key, entry) {
        if (this.#ttlMs <= 0)
            return;
        try {
            await mkdir(this.directory, { recursive: true });
            await writeFile(this.#file(key), JSON.stringify(entry), 'utf8');
        }
        catch {
            // A cache write failure must never fail the verification.
        }
    }
}
//# sourceMappingURL=cache.js.map