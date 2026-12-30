/**
 * Stable, machine-routable failures for cn-grant-proposal-precheck.
 * @module cn-grant-proposal-precheck/errors
 */
export class GrantError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'GrantError';
    this.code = code;
  }
}
