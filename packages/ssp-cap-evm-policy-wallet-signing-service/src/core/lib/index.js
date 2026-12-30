/**
 * ssp-evm-wallet-core - agent-safe EVM wallet core.
 *
 * Everything key-related is local and encrypted at rest; every signing
 * operation is authorized by a declarative policy before a key is touched.
 *
 * @module ssp-evm-wallet-core
 */
export * from './types.js';
export * from './crypto.js';
export * from './account.js';
export * from './chains.js';
export * from './redact.js';
export * from './audit.js';
export * from './tokens.js';
export * from './intent.js';
export { TxJournal } from './journal.js';
export { AddressBook } from './addressbook.js';
export * from './security.js';
export * from './simulate.js';
export { Denylist, DENYLIST_FEEDS, parseFeed } from './denylist.js';
export { defaultLimits, validateLimits, normalizeLimits, checkLimits, limitUsage, isTighteningLimits, hasLimits, } from './limits.js';
export { WalletVault, VaultLockedError, AccountNotFoundError } from './vault.js';
export * from './signer.js';
export * from './provider.js';
export * from './policy/types.js';
export { evaluatePolicy, validatePolicy, summarizeRequest, selectorOfData, orderedRules, normalizeChainId, intentOf, } from './policy/evaluate.js';
export { policyPreset, detectPreset } from './policy/presets.js';
export { SpendTracker } from './policy/spend.js';
//# sourceMappingURL=index.js.map