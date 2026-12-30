/**
 * Local transaction journal: every transaction this wallet signed, with its
 * lifecycle status.
 *
 * The journal is what makes agent retries safe. A transaction is journaled
 * (with its hash) *before* broadcast, so a timeout or crash mid-broadcast
 * leaves a record the agent can query instead of blindly re-sending and
 * paying twice. It also backs status lookups, history, and speed-up/cancel
 * (which need the original nonce, calldata, and fees).
 *
 * Contains no secrets: only public transaction fields.
 *
 * @module ssp-evm-wallet-core/journal
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
/** Keep the journal bounded. */
const MAX_ENTRIES = 1000;
/** Append/update store for signed transactions, backed by `tx-journal.json`. */
export class TxJournal {
    state = { version: 1, entries: [] };
    path;
    constructor(directory) {
        this.path = join(directory, 'tx-journal.json');
    }
    /** Load from disk (missing file is an empty journal). */
    async load() {
        try {
            const parsed = JSON.parse(await readFile(this.path, 'utf8'));
            if (parsed.version !== 1 || !Array.isArray(parsed.entries))
                throw new Error('invalid tx journal');
            this.state = parsed;
        }
        catch (error) {
            if (error.code === 'ENOENT')
                this.state = { version: 1, entries: [] };
            else
                throw error;
        }
    }
    /** Record a newly signed transaction. */
    async add(entry) {
        const full = { ...entry, updatedAt: entry.submittedAt };
        this.state.entries = [...this.state.entries.filter((existing) => existing.hash !== entry.hash), full].slice(-MAX_ENTRIES);
        await this.persist();
        return { ...full };
    }
    /** Patch an entry by hash; returns the updated entry. */
    async update(hash, patch) {
        const index = this.state.entries.findIndex((entry) => entry.hash.toLowerCase() === hash.toLowerCase());
        if (index < 0)
            return undefined;
        const next = { ...this.state.entries[index], ...patch, updatedAt: Date.now() };
        this.state.entries[index] = next;
        await this.persist();
        return { ...next };
    }
    /** Look up by hash (case-insensitive). */
    get(hash) {
        const found = this.state.entries.find((entry) => entry.hash.toLowerCase() === hash.toLowerCase());
        return found === undefined ? undefined : { ...found };
    }
    /** Look up the entry created for an idempotency key. */
    byIdempotencyKey(key) {
        const found = [...this.state.entries].reverse().find((entry) => entry.idempotencyKey === key);
        return found === undefined ? undefined : { ...found };
    }
    /** Newest-first listing with optional filters. */
    list(filter = {}) {
        const from = filter.from?.toLowerCase();
        return [...this.state.entries]
            .reverse()
            .filter((entry) => (from === undefined || entry.from.toLowerCase() === from) && (filter.chainId === undefined || entry.chainId === filter.chainId))
            .slice(0, filter.limit ?? 20)
            .map((entry) => ({ ...entry }));
    }
    async persist() {
        await mkdir(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.tmp-${randomBytes(4).toString('hex')}`;
        await writeFile(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 });
        await rename(tmp, this.path);
    }
}
//# sourceMappingURL=journal.js.map