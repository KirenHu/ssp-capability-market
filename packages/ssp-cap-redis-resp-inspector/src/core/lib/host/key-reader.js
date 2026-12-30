import { MAX_KEY_BYTES, MAX_SCAN_JSON_BYTES, MAX_SCAN_KEYS } from "../domain.js";
import { connectionErrorCode } from "./connection-service.js";
import { RedisFrameError } from "./resp.js";
import { RedisScanCursors, scanReply } from "./scan-cursors.js";
import { byteIdentity } from "./byte-identity.js";
/** MATCH filters returned names; COUNT is a Redis work hint, not a hard limit. */
export const KEY_SCAN_SCOPE = Object.freeze({ command: 'SCAN', traversal: 'current_db_keyspace', match: 'key_names', countHint: 100, countIsLimit: false, fullIterationMayTraverseEntireKeyspace: true });
/** Exactly one SCAN per explicit action; cursor tokens cannot be replayed or moved. */
export class RedisKeys {
    connections;
    scans = new RedisScanCursors();
    constructor(connections) {
        this.connections = connections;
    }
    disposeSession(sessionId) { this.scans.disposeSession(sessionId); }
    dispose() { this.scans.dispose(); }
    async scan(sessionId, request, signal) {
        let scan;
        try {
            signal.throwIfAborted();
            this.connections.assertTarget(sessionId, request.target);
            scan = this.scans.begin(sessionId, JSON.stringify([request.target.id, request.target.generation, request.target.db, request.pattern]), request.cursor);
            const current = scan;
            const guard = () => { this.scans.validate(sessionId, current); };
            const reply = await this.connections.read(sessionId, request.target, 'SCAN', [current.cursor, 'MATCH', request.pattern, 'COUNT', String(KEY_SCAN_SCOPE.countHint)], signal, guard);
            const { cursor, values } = scanReply(reply);
            if (values.length > MAX_SCAN_KEYS)
                throw new RedisFrameError('oversize');
            const unique = new Map();
            for (const raw of values) {
                if (!Buffer.isBuffer(raw))
                    throw new RedisFrameError('protocol');
                if (raw.length > MAX_KEY_BYTES)
                    throw new RedisFrameError('oversize');
                const base64 = raw.toString('base64');
                unique.set(base64, byteIdentity(raw));
            }
            guard();
            signal.throwIfAborted();
            const token = this.scans.advance(sessionId, current, cursor);
            const result = { state: 'page', error: null, keys: [...unique.values()], cursor: token, sampledAt: new Date().toISOString() };
            // Base64/JSON amplification is budgeted as well; never advance after dropping keys.
            if (Buffer.byteLength(JSON.stringify(result)) > MAX_SCAN_JSON_BYTES)
                throw new RedisFrameError('oversize');
            return result;
        }
        catch (error) {
            if (scan !== undefined) {
                // SCAN has no server-side cursor state; only restore if this remains
                // the same connection and no newer scan has replaced this state.
                let restored = false;
                if (signal.aborted) {
                    try {
                        this.connections.assertTarget(sessionId, request.target);
                        restored = this.scans.restore(sessionId, scan, request.cursor);
                    }
                    catch { /* target changed */ }
                }
                if (!restored)
                    this.scans.discard(sessionId, scan);
            }
            return { state: 'failed', error: signal.aborted ? 'cancelled' : connectionErrorCode(error), keys: [], cursor: null, sampledAt: new Date().toISOString() };
        }
    }
}
