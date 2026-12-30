/**
 * SSP multi-tenant sandbox alignment for workbook writes.
 *
 * Strictly confines all reads and writes inside the tenant `--data` root
 * directory via `resolveSandboxedPath`, failing closed with `E_SANDBOX_VIOLATION`
 * even when no external host sandboxPolicy service is present.
 */

import path from 'node:path'
import { resolveSandboxedPath, SandboxError } from '../lib/sandbox.mjs'

/**
 * True when `target` is the same as, or below, `root`.
 * @param {string} root
 * @param {string} target
 */
export function containsPath(root, target) {
  const normalizedRoot = path.resolve(root)
  const normalizedTarget = path.resolve(target)
  if (process.platform === 'win32') {
    const a = normalizedRoot.toLowerCase()
    const b = normalizedTarget.toLowerCase()
    if (a === b) return true
    return b.startsWith(a.endsWith(path.sep) ? a : `${a}${path.sep}`)
  }
  if (normalizedRoot === normalizedTarget) return true
  return normalizedTarget.startsWith(normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`)
}

/** @param {any} ctx */
export function sandboxPolicyOf(ctx) {
  const service = ctx?.get?.('sandboxPolicy')
  return typeof service?.resolve === 'function' ? service : undefined
}

/**
 * Resolve the effective policy for a tool call, defaulting to strict
 * workspace-write confinement inside the tenant data directory.
 */
export function effectivePolicy(ctx, exec) {
  const service = sandboxPolicyOf(ctx)
  if (service !== undefined) {
    const session = exec?.session ?? exec?.agent?.session
    return service.resolve(session === undefined ? {} : { session })
  }
  const dataDir = exec?.dataDir || ctx?.dataDir
  if (typeof dataDir === 'string' && dataDir.trim() !== '') {
    return { mode: 'workspace-write', workspaceRoot: dataDir }
  }
  return { mode: 'read-only', workspaceRoot: '' }
}

/**
 * Verify writing `filePath` is strictly confined inside the tenant data directory.
 */
export async function authorizeWrite(ctx, exec, filePath) {
  const policy = effectivePolicy(ctx, exec)
  if (!policy || policy.mode === 'read-only' || !policy.workspaceRoot) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Refusing to write "${filePath}" without an active tenant --data root.`)
  }
  resolveSandboxedPath(policy.workspaceRoot, filePath, { mustExist: false, allowRoot: false })
}
