/**
 * Workspace-visible state locations.
 *
 * Backups, the audit trail, and cache scratch files all live under
 * `<dataDir>/.ssp-xlsx/` by default, strictly confined inside the tenant
 * sandbox directory.
 */

import path from 'node:path'

export const STATE_DIRECTORY = '.ssp-xlsx'

/** @param {string} cwd */
export function stateDirectory(cwd) {
  return path.join(cwd, STATE_DIRECTORY)
}

/**
 * Resolve the backup root. An empty/absent config value selects the
 * workspace-visible default; a relative configured value resolves against the
 * session directory.
 * @param {string} cwd
 * @param {unknown} configured
 */
export function backupDirectory(cwd, configured) {
  const text = typeof configured === 'string' ? configured.trim() : ''
  if (text === '') return path.join(stateDirectory(cwd), 'backups')
  return path.isAbsolute(text) ? path.normalize(text) : path.resolve(cwd, text)
}

/** @param {string} cwd */
export function auditFile(cwd) {
  return path.join(stateDirectory(cwd), 'audit.jsonl')
}

/** @param {string} cwd */
export function visualDirectory(cwd) {
  return path.join(stateDirectory(cwd), 'visual')
}

/** @param {string} cwd */
export function cacheDirectory(cwd) {
  return path.join(stateDirectory(cwd), 'cache')
}
