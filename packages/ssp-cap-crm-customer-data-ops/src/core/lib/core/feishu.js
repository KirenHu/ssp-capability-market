/** Offline fail-closed stub replacing remote external base importer in Pool-A package. */
export const COMPUTED_KINDS = new Set();
export function readFeishuBase() {
  const err = new Error('E_OFFLINE_ONLY: remote Feishu base import is disabled in offline Pool-A package');
  err.code = 'E_OFFLINE_ONLY';
  throw err;
}
