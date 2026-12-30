/**
 * Host file helpers: path resolution, bounded reads, hash/version tokens,
 * per-file serialization and atomic publication.
 *
 * The plugin writes through Node's host filesystem because `ctx.fs` exposes
 * text writes only; the tool layer resolves the session working directory and
 * the plugin keeps the operation non-destructive with a backup and a temp-file
 * rename.
 */

import { createHash, randomBytes } from 'node:crypto'
import { promises as fs, constants } from 'node:fs'
import path from 'node:path'
import { XlsxError, fail } from './errors.js'
import { resolveSandboxedPath, SandboxError } from '../lib/sandbox.mjs'

/**
 * Resolve a caller-supplied path strictly within the tenant --data directory (`cwd`).
 * Explicitly forbids `~` homedir expansion, `..` traversal, out-of-root absolute paths,
 * null bytes, and symlink escapes.
 */
export function resolveFilePath(input, cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Tenant --data directory (cwd) is required for file resolution.')
  }
  const text = String(input ?? '').trim()
  if (text.length === 0) fail('INVALID_PATH', 'path must not be empty')
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory expansion (~) is forbidden outside tenant sandbox: ${text}`)
  }
  return resolveSandboxedPath(cwd, text, { mustExist: false, allowRoot: true })
}

export function versionOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16)
}

export function hashOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Stat a regular file with a friendly failure. */
export async function statRegularFile(filePath) {
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch (error) {
    if (error instanceof Error && error.code === 'ENOENT') {
      fail('FILE_NOT_FOUND', `cannot read "${filePath}": file not found`, 'Check the path and retry.', {
        zh: `无法读取 "${filePath}"：文件不存在`,
        zhHint: '检查路径后重试。',
      })
    }
    fail('FILE_ACCESS', `cannot read "${filePath}": ${error instanceof Error ? error.message : String(error)}`, 'Check the file permissions and retry.', {
      zh: `无法读取 "${filePath}"：${error instanceof Error ? error.message : String(error)}`,
      zhHint: '检查文件权限后重试。',
    })
  }
  if (!stat.isFile()) {
    fail('NOT_A_FILE', `cannot read "${filePath}": not a regular file`, 'Pass a workbook file path.', {
      zh: `无法读取 "${filePath}"：不是普通文件`,
      zhHint: '请传入工作簿文件路径。',
    })
  }
  return stat
}

/** Read a whole workbook with a byte cap before materializing it. */
export async function readFileBounded(filePath, maxBytes) {
  const stat = await statRegularFile(filePath)
  if (stat.size > maxBytes) {
    fail('FILE_TOO_LARGE', `"${filePath}" is ${stat.size} bytes; the configured limit is ${maxBytes} bytes`, 'Increase maxFileBytes in the plugin config or split the workbook.', {
      zh: `"${filePath}" 有 ${stat.size} 字节，超过配置上限 ${maxBytes} 字节`,
      zhHint: '在插件设置里调大 maxFileBytes，或拆分工作簿。',
    })
  }
  const buffer = await fs.readFile(filePath)
  return { buffer, stat }
}

/** Atomically replace a file with new bytes, preserving its permission bits. */
export async function writeFileAtomic(filePath, buffer) {
  const directory = path.dirname(filePath)
  await fs.mkdir(directory, { recursive: true })
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  let mode
  try {
    mode = (await fs.stat(filePath)).mode & 0o777
  } catch {
    mode = 0o666
  }
  let handle
  try {
    handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode)
    await handle.writeFile(buffer)
    await handle.sync()
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
  try {
    await fs.chmod(temporary, mode).catch(() => {})
    await fs.rename(temporary, filePath)
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    fail('WRITE_FAILED', `cannot replace "${filePath}": ${error instanceof Error ? error.message : String(error)}`)
  }
}

const locks = new Map()

/** Serialize mutating work for one canonical file inside this process. */
export async function withFileLock(key, work) {
  const previous = locks.get(key) ?? Promise.resolve()
  let release
  const current = new Promise(resolve => { release = resolve })
  const tail = previous.then(() => current)
  locks.set(key, tail)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}

/** Real case-folded identity used as the lock and backup key. */
export async function fileIdentity(filePath) {
  try {
    const real = await fs.realpath(filePath)
    return process.platform === 'win32' ? real.toLowerCase() : real
  } catch {
    return process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath)
  }
}

export function backupRoot(configured, cwd) {
  if (configured !== undefined && configured !== null && String(configured).trim() !== '') {
    return path.resolve(String(configured))
  }
  if (typeof cwd === 'string' && cwd.trim() !== '') {
    return path.join(path.resolve(cwd), '.ssp-xlsx', 'backups')
  }
  throw new SandboxError('E_SANDBOX_VIOLATION', 'Backup directory must be explicitly configured inside tenant --data directory.')
}

export { XlsxError }
