/**
 * Types for the declarative signing-policy engine.
 *
 * A {@link SigningPolicy} decides, for every signing request, whether the
 * wallet signs autonomously (`allow`), refuses (`deny`), or surfaces a human
 * approval prompt (`ask`). Rules are evaluated in priority order and the
 * first match wins; requests matching no rule fall back to
 * {@link SigningPolicy.defaultEffect}.
 *
 * @module ssp-evm-wallet-core/policy/types
 */
export {};
//# sourceMappingURL=types.js.map