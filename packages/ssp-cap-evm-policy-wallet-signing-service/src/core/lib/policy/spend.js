/**
 * Rolling-24h spend tracker for daily value caps.
 *
 * Signed transaction values are appended to a small JSON state file; queries
 * sum entries inside the last 24h. Old entries are pruned on every write so
 * the file stays bounded.
 *
 * @module ssp-evm-wallet-core/policy/spend
 */
import { readFile, rename, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ReloadingState } from '../reloading.js';
function parseSpendState(raw) {
    const parsed = raw;
    if (parsed?.version !== 1 || !Array.isArray(parsed.events))
        throw new Error('invalid spend-state document');
    return parsed;
}
const WINDOW_MS = 24 * 60 * 60 * 1000;
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Tracks signed value over a rolling 24h window, backed by one JSON file. */
export class SpendTracker {
    /** Follows the state file, so every process sees the operations the others signed. */
    file;
    path;
    constructor(directory) {
        this.path = join(directory, 'spend-state.json');
        this.file = new ReloadingState(this.path, { version: 1, events: [] }, parseSpendState);
    }
    get state() {
        return this.file.get();
    }
    set state(next) {
        this.file.set(next);
    }
    /** Load state from disk (missing file is a fresh tracker). */
    async load() {
        try {
            const raw = await readFile(this.path, 'utf8');
            this.state = parseSpendState(JSON.parse(raw));
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                this.state = { version: 1, events: [] };
            }
            else {
                throw error;
            }
        }
    }
    /** Rolling-24h signed value for one signer (wei). */
    spentLast24hWei(from, now = Date.now()) {
        const floor = now - WINDOW_MS;
        const lower = from.trim().toLowerCase();
        let total = 0n;
        for (const event of this.state.events) {
            if (event.ts >= floor && event.from.toLowerCase() === lower)
                total += BigInt(event.valueWei);
        }
        return total;
    }
    /** Rolling-24h amount of one token signed away by one signer (atomic units). */
    tokenSpentLast24h(from, token, now = Date.now()) {
        const floor = now - WINDOW_MS;
        const lowerFrom = from.trim().toLowerCase();
        const lowerToken = token.trim().toLowerCase();
        let total = 0n;
        for (const event of this.state.events) {
            if (event.ts < floor || event.from.toLowerCase() !== lowerFrom)
                continue;
            if (event.token?.toLowerCase() !== lowerToken || event.tokenAmount === undefined)
                continue;
            total += BigInt(event.tokenAmount);
        }
        return total;
    }
    /** Every signer's operations inside the rolling 24h window (wallet-wide limits). */
    windowEvents(now = Date.now()) {
        const floor = now - WINDOW_MS;
        return this.state.events
            .filter((event) => event.ts >= floor)
            .map((event) => ({
            ts: event.ts,
            chainId: event.chainId,
            valueWei: event.valueWei,
            ...(event.token !== undefined ? { token: event.token } : {}),
            ...(event.tokenAmount !== undefined ? { tokenAmount: event.tokenAmount } : {}),
        }));
    }
    /** Secret-free view of the signed-operation history (for policy gates). */
    events() {
        return this.state.events.map((event) => ({ ts: event.ts, from: event.from, to: event.to }));
    }
    /** Record one signed operation (transaction, or a typed-data payment authorization). */
    async record(event) {
        this.state.events.push({ ts: event.ts ?? Date.now(), ...event, from: event.from });
        await this.persist();
    }
    /** Drop entries older than the prune horizon. */
    async prune(now = Date.now()) {
        const floor = now - PRUNE_AFTER_MS;
        const before = this.state.events.length;
        this.state.events = this.state.events.filter((event) => event.ts >= floor);
        if (this.state.events.length !== before)
            await this.persist();
    }
    async persist() {
        await mkdir(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.tmp-${randomBytes(4).toString('hex')}`;
        await writeFile(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 });
        await rename(tmp, this.path);
    }
}
//# sourceMappingURL=spend.js.map