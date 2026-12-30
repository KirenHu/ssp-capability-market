import { relative } from 'node:path';
import { fail } from './errors.js';

export async function workspaceDirectory(exec) {
  const dir = exec?.sandbox?.root || exec?.dataDir || process.env.SSP_DATA_DIR;
  if (!dir) fail('CONFIGURATION_MISSING', 'SSP tenant --data directory is required.');
  return dir;
}

export async function resolveWorkspacePath(exec, requested, label = 'path') {
  if (typeof requested !== 'string' || requested.trim() === '') {
    fail('INVALID_INPUT', `${label} is required.`);
  }
  if (!exec?.sandbox) fail('CONFIGURATION_MISSING', 'Tenant sandbox context is required.');
  const full = exec.sandbox.resolve(requested, { mustExist: false, allowRoot: false });
  return { workspace: exec.sandbox.root, full, relative: relative(exec.sandbox.root, full) };
}
