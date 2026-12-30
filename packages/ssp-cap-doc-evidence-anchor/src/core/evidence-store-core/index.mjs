/**
 * Inlined pure-JS content-addressed REP evidence store core (Apache-2.0).
 * @module evidence-store-core
 */
export { EvidenceStore, RepStoreError, snapshotTextOf } from './store.js';
export { hashRefHex, isHashRef, objectPathOf, sha256Hex, sha256Json, snapshotIdOf, stableId } from './hash.js';
export { validateRep, repErrors } from './validate.js';
