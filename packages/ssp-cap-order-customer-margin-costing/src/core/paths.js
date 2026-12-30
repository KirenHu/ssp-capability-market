import path from 'node:path'

/** Resolve relative paths strictly against an explicit sandbox baseDir; forbid ~ expansion. */
export function resolveUserPath(input, baseDir) {
  const value = String(input ?? '').trim()
  if (!value) return ''
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    const err = new Error(`Home directory path is forbidden inside tenant sandbox: ${value}`)
    err.code = 'E_SANDBOX_VIOLATION'
    throw err
  }
  if (!baseDir) {
    const err = new Error('Explicit sandbox baseDir is required.')
    err.code = 'E_SANDBOX_VIOLATION'
    throw err
  }
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(baseDir, value)
}

/** Tenant-isolated data directory; never falls back to home directory. */
export function resolveDataDir(pluginName, configured) {
  const root = configured && String(configured).trim()
    ? String(configured).trim()
    : (process.env.SSP_DATA_DIR ? path.join(process.env.SSP_DATA_DIR, pluginName) : '')
  if (!root) {
    const err = new Error('Tenant dataDir (--data / SSP_DATA_DIR) is required.')
    err.code = 'E_SANDBOX_VIOLATION'
    throw err
  }
  return path.resolve(root)
}
