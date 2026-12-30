import { randomUUID } from 'node:crypto';
import { ConnectionFailure } from "./connection-service.js";
import { RedisFrameError } from "./resp.js";
/** All SCAN-family cursors are unsigned-64-bit bulk strings, not JS numbers. */
export function scanReply(reply) {
    if (!Array.isArray(reply) || reply.length !== 2 || !Buffer.isBuffer(reply[0]) || !Array.isArray(reply[1]))
        throw new RedisFrameError('protocol');
    const cursor = reply[0].toString('utf8');
    if (!/^(?:0|[1-9]\d{0,19})$/u.test(cursor) || BigInt(cursor) > (1n << 64n) - 1n)
        throw new RedisFrameError('protocol');
    return { cursor, values: reply[1] };
}
/** One in-flight scan per owner, with a consumed token and a reader-defined binding.
 * Each reader owns a store, so different collection views do not invalidate one another.
 */
export class RedisScanCursors {
    sessions = new Map();
    begin(sessionId, binding, token) {
        if (token === null) {
            const state = { binding, cursor: '0', token: null };
            this.sessions.set(sessionId, state);
            return state;
        }
        const state = this.sessions.get(sessionId);
        if (state === undefined || state.binding !== binding || state.token !== token)
            throw new ConnectionFailure('stale');
        state.token = null;
        return state;
    }
    validate(sessionId, state) {
        if (this.sessions.get(sessionId) !== state)
            throw new ConnectionFailure('stale');
    }
    /** A cancelled SCAN can retry the same stateless cursor after its reply drains. */
    restore(sessionId, state, token) {
        if (this.sessions.get(sessionId) !== state || state.token !== null)
            return false;
        if (token === null)
            this.sessions.delete(sessionId);
        else
            state.token = token;
        return true;
    }
    advance(sessionId, state, cursor) {
        this.validate(sessionId, state);
        const token = cursor === '0' ? null : randomUUID();
        if (token === null)
            this.sessions.delete(sessionId);
        else {
            state.cursor = cursor;
            state.token = token;
        }
        return token;
    }
    discard(sessionId, state) { if (this.sessions.get(sessionId) === state)
        this.sessions.delete(sessionId); }
    disposeSession(sessionId) { this.sessions.delete(sessionId); }
    dispose() { this.sessions.clear(); }
}
