// lib/deliver.mjs — 还原结果的受控明文交付（严格绑定租户 dataDir/restore，零外部宿主依赖）。
// 权限与失败关闭：目录 0700、文件 0600；目录与目标文件均先 lstat 并拒绝符号链接；
// 严禁回退至 os.tmpdir()，所有写入必须落在单租户 --data 沙箱内的 restore 目录。

import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 默认交付目录名（严格位于单租户 dataDir 下的 restore 子目录）。 */
export const RESTORE_DIR_NAME = 'restore'

/** 交付文件名前缀（真正写入前先 lstat 拒绝符号链接）。 */
export const RESTORE_FILE_PREFIX = 'restore-'

const DIR_MODE = 0o700
const FILE_MODE = 0o600

/**
 * 解析交付目录：严格绑定至 `<dataDir>/restore`（绝不回退 os.tmpdir()）。
 * 若提供相对子路径，必须保持在 `<dataDir>/restore` 之内。
 * @param {string} dataDir - 已规范化的单租户沙箱根目录。
 * @param {string} [subDir] - 可选子目录名。
 * @returns {string} 绝对目录路径。
 */
export function resolveRestoreDir(dataDir, subDir = '') {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw new Error('ssp-pii-dlp: dataDir is required for restore delivery (os.tmpdir fallback is disabled)')
  }
  const base = path.resolve(dataDir, RESTORE_DIR_NAME)
  const raw = typeof subDir === 'string' ? subDir.trim() : ''
  if (raw === '') return base
  const target = path.resolve(base, raw)
  const rel = path.relative(base, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('E_SANDBOX_VIOLATION: restore subdirectory escapes <dataDir>/restore')
  }
  return target
}

export function restoreFilePath(dir, sessionId) {
  const digest = createHash('sha256').update(String(sessionId ?? '')).digest('hex').slice(0, 16)
  return path.join(dir, `${RESTORE_FILE_PREFIX}${digest}.txt`)
}

async function assertNotSymlink(target, what) {
  try {
    const stats = await lstat(target)
    if (stats.isSymbolicLink()) {
      throw new Error(`E_SANDBOX_VIOLATION: ${what} is a symbolic link: refusing to write plaintext through it`)
    }
    return stats
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined
    throw error
  }
}

export async function deliverPlaintext({ dir, sessionId, text }) {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new Error('ssp-pii-dlp: restore dir is required')
  }
  const target = restoreFilePath(dir, sessionId)
  await assertNotSymlink(dir, 'restoreDir')
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  const dirStats = await assertNotSymlink(dir, 'restoreDir')
  if (dirStats === undefined || !dirStats.isDirectory()) {
    throw new Error('restoreDir is not a directory')
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && dirStats.uid !== uid) {
    throw new Error('restoreDir is owned by another user: refusing to write plaintext there')
  }
  await chmod(dir, DIR_MODE)
  await assertNotSymlink(target, 'restore file')
  const body = typeof text === 'string' ? text : String(text)
  await writeFile(target, body, { encoding: 'utf8', mode: FILE_MODE, flag: 'w' })
  await chmod(target, FILE_MODE)
  return { path: target, bytes: Buffer.byteLength(body, 'utf8') }
}
