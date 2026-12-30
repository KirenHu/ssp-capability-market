/**
 * Hash-chained audit events.
 *
 * Each event hashes its own canonical JSON plus the previous event's hash, so
 * removing, reordering or editing an event breaks the chain and is detected by
 * {@link verifyAuditChain}. The chain is append-only: callers never rewrite a
 * stored event.
 *
 * @module evidence-store-core/audit
 */
import { sha256Json, stableId } from "./hash.js";
/**
 * Compute the audit hash over every event field except `hash` itself.
 * @param event - the event body.
 * @returns the lowercase hex digest.
 */
export function auditEventHash(event) {
    return sha256Json({
        eventId: event.eventId,
        at: event.at,
        actor: event.actor,
        type: event.type,
        payload: event.payload,
        ...(event.prevHash === undefined ? {} : { prevHash: event.prevHash }),
    });
}
/**
 * Build one hashed audit event.
 * @param input - the event body.
 * @param now - clock override (tests).
 * @returns the event including its hash.
 */
export function createAuditEvent(input, now = () => new Date()) {
    const at = input.at ?? now().toISOString();
    const body = {
        eventId: input.eventId ?? stableId('evt', [input.type, at, input.payload]),
        at,
        actor: input.actor,
        type: input.type,
        payload: input.payload,
        ...(input.prevHash === undefined ? {} : { prevHash: input.prevHash }),
    };
    return { ...body, hash: auditEventHash(body) };
}
/**
 * Recompute every event hash and the link to its predecessor.
 *
 * Runtime data is treated defensively: a malformed event becomes a chain defect
 * instead of an exception, because this function is used on untrusted records.
 * @param events - the chain in append order.
 * @returns every defect found (empty means the chain is intact).
 */
export function verifyAuditChain(events) {
    const issues = [];
    const seen = new Set();
    let previousHash;
    for (const [index, event] of events.entries()) {
        if (typeof event !== 'object' || event === null || Array.isArray(event)) {
            issues.push({ index, code: 'event.hash_mismatch', message: 'audit event must be an object' });
            continue;
        }
        const eventId = typeof event.eventId === 'string' ? event.eventId : `events[${index}]`;
        let expected;
        try {
            expected = auditEventHash(event);
        }
        catch (error) {
            issues.push({
                index,
                code: 'event.hash_mismatch',
                message: `event ${eventId} hash cannot be recomputed: ${error.message}`,
            });
        }
        if (expected !== undefined && expected !== event.hash) {
            issues.push({
                index,
                code: 'event.hash_mismatch',
                message: `event ${eventId} hash mismatch: recorded ${String(event.hash)}, recomputed ${expected}`,
            });
        }
        if (seen.has(eventId)) {
            issues.push({ index, code: 'event.duplicate_id', message: `duplicate audit event id ${eventId}` });
        }
        seen.add(eventId);
        if (previousHash === undefined) {
            if (event.prevHash !== undefined) {
                issues.push({
                    index,
                    code: 'event.unexpected_prev',
                    message: `first event ${eventId} must not carry prevHash`,
                });
            }
        }
        else if (event.prevHash !== previousHash) {
            issues.push({
                index,
                code: 'event.prev_mismatch',
                message: `event ${eventId} prevHash does not match the preceding event hash`,
            });
        }
        previousHash = typeof event.hash === 'string' ? event.hash : undefined;
    }
    return issues;
}
