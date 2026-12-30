import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { SandboxError } from '../lib/sandbox.mjs';

/** A single export filename component: no separators, no whitespace, max 120 chars. */
export const SAFE_EXPORT_FILENAME = /^[A-Za-z0-9._-]{1,120}$/;

/**
 * Resolve a caller-supplied export filename strictly inside a base directory under --data.
 * Rejects traversal, path separators, dot-segments, null bytes, and symlink escapes with E_SANDBOX_VIOLATION.
 */
export async function safeExportPath(baseDir, filename) {
    if (
        typeof filename !== 'string' ||
        filename.includes('\0') ||
        filename === '.' ||
        filename === '..' ||
        filename.includes('/') ||
        filename.includes('\\') ||
        !SAFE_EXPORT_FILENAME.test(filename)
    ) {
        throw new SandboxError(
            'E_SANDBOX_VIOLATION',
            `Unsafe export filename rejected: ${JSON.stringify(filename)}`
        );
    }
    const base = path.resolve(baseDir);
    const candidate = path.resolve(base, filename);
    if (!candidate.startsWith(base + path.sep)) {
        throw new SandboxError(
            'E_SANDBOX_VIOLATION',
            `Export path escapes sandbox export directory: ${JSON.stringify(filename)}`
        );
    }
    await mkdir(base, { recursive: true });
    const realBase = await realpath(base);
    const realCandidate = path.resolve(realBase, filename);
    if (!realCandidate.startsWith(realBase + path.sep)) {
        throw new SandboxError(
            'E_SANDBOX_VIOLATION',
            `Export path escapes base directory after realpath: ${JSON.stringify(filename)}`
        );
    }
    return realCandidate;
}
