import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ImportCustomsError } from './errors.js';

export const SAFE_EXPORT_FILENAME = /^[A-Za-z0-9._-]{1,120}$/;

export async function safeExportPath(baseDir, filename) {
  if (typeof filename !== 'string' || !SAFE_EXPORT_FILENAME.test(filename)) {
    throw new ImportCustomsError('E_IMPORT_PATH_INVALID', `导出文件名不安全：${JSON.stringify(filename)}`);
  }
  const base = path.resolve(baseDir);
  const candidate = path.resolve(base, filename);
  if (!candidate.startsWith(base + path.sep)) {
    throw new ImportCustomsError('E_IMPORT_PATH_INVALID', `导出路径越过了导出目录：${JSON.stringify(filename)}`);
  }
  await mkdir(base, { recursive: true });
  const realBase = await realpath(base);
  const realCandidate = path.resolve(realBase, filename);
  if (!realCandidate.startsWith(realBase + path.sep)) {
    throw new ImportCustomsError('E_IMPORT_PATH_INVALID', `realpath 之后导出路径越界：${JSON.stringify(filename)}`);
  }
  try {
    const lst = await lstat(realCandidate);
    if (lst.isSymbolicLink()) {
      const err = new Error(`目标导出路径为符号链接，拒绝写入：${JSON.stringify(filename)}`);
      err.code = 'E_SANDBOX_VIOLATION';
      throw err;
    }
  } catch (e) {
    if (e && e.code !== 'ENOENT') throw e;
  }
  return realCandidate;
}
