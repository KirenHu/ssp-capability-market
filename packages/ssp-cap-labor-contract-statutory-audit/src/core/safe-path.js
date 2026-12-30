import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { LaborError } from './labor.js';

export const SAFE_EXPORT_FILENAME = /^[A-Za-z0-9._-]{1,120}$/;

export async function safeExportPath(baseDir, filename) {
  if (typeof filename !== 'string' || !SAFE_EXPORT_FILENAME.test(filename)) {
    throw new LaborError('E_LABOR_PATH_INVALID', `unsafe export filename: ${JSON.stringify(filename)}`);
  }
  const base = path.resolve(baseDir);
  const candidate = path.resolve(base, filename);
  if (!candidate.startsWith(base + path.sep)) {
    throw new LaborError('E_LABOR_PATH_INVALID', `export path escapes base directory: ${JSON.stringify(filename)}`);
  }
  try {
    await mkdir(base, { recursive: true });
    const realBase = await realpath(base);
    const realCandidate = path.resolve(realBase, filename);
    if (!realCandidate.startsWith(realBase + path.sep)) {
      throw new LaborError('E_LABOR_PATH_INVALID', `export path escapes base directory after realpath: ${JSON.stringify(filename)}`);
    }
    try {
      const lst = await lstat(realCandidate);
      if (lst.isSymbolicLink()) {
        throw new LaborError('E_SANDBOX_VIOLATION', `export target is a symlink: ${JSON.stringify(filename)}`);
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') throw e;
    }
    return realCandidate;
  } catch (error) {
    if (error instanceof LaborError) throw error;
    throw new LaborError('E_LABOR_PATH_INVALID', String(error));
  }
}
