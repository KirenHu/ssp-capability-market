/**
 * Host-neutral pure-JS audit chain, canonical JSON, and stable ID helpers (Apache-2.0).
 * @module evidence-store-core
 */
export { canonicalJson } from './canonical.js';
export { createAuditEvent, verifyAuditChain } from './audit.js';
export { sha256Hex, stableId } from './hash.js';
