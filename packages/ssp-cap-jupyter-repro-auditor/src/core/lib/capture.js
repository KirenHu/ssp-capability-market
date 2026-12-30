/**
 * Capture structure: notebook hash, environment-file hashes, analysis.
 * @module jupyter-repro-auditor/capture
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
/** Environment declarations recognized next to the notebook. */
export const ENV_FILES = [
    'requirements.txt',
    'environment.yml',
    'environment.yaml',
    'pyproject.toml',
    'Pipfile',
    'Pipfile.lock',
    'poetry.lock',
    'uv.lock',
    'renv.lock',
    'setup.py',
    'Dockerfile',
    '.python-version',
    '.nvmrc',
];
/** Hash bytes as sha256 hex. */
export function sha256Of(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}
/**
 * Hash the notebook and any environment declarations in its directory.
 * @param directory - notebook directory.
 * @param notebookPath - absolute notebook path.
 * @param analysis - notebook analysis.
 * @param capturedAt - ISO timestamp.
 * @param maxBytes - per-file hash cap for environment files.
 * @returns the capture.
 */
export async function buildCapture(directory, notebookPath, analysis, capturedAt, maxBytes = 8 * 1024 * 1024) {
    const notebookBytes = await readFile(notebookPath);
    const notebookInfo = await stat(notebookPath);
    const warnings = [];
    let entries = [];
    try {
        entries = await readdir(directory);
    }
    catch {
        warnings.push(`cannot list the notebook directory: ${directory}`);
    }
    const realDir = await realpath(directory);
    const environment = [];
    for (const name of ENV_FILES) {
        if (!entries.includes(name))
            continue;
        const absolute = path.join(directory, name);
        try {
            const linfo = await lstat(absolute);
            if (linfo.isSymbolicLink()) {
                const targetReal = await realpath(absolute);
                const rel = path.relative(realDir, targetReal);
                if (rel.startsWith('..') || path.isAbsolute(rel)) {
                    warnings.push(`skipped external symlink environment file: ${name}`);
                    continue;
                }
            }
            const info = await stat(absolute);
            if (!info.isFile())
                continue;
            if (info.size > maxBytes) {
                warnings.push(`not hashed (larger than ${maxBytes} bytes): ${name}`);
                continue;
            }
            environment.push({ path: name, bytes: info.size, sha256: sha256Of(await readFile(absolute)) });
        }
        catch (error) {
            warnings.push(`cannot read ${name}: ${error.message}`);
        }
    }
    if (environment.length === 0)
        warnings.push('no environment declaration (requirements.txt, environment.yml, pyproject.toml, renv.lock …) was found next to the notebook');
    return {
        notebook: {
            path: path.basename(notebookPath),
            bytes: notebookInfo.size,
            sha256: sha256Of(notebookBytes),
            ...(analysis.nbformat === undefined ? {} : { nbformat: analysis.nbformat }),
        },
        analysis,
        environment,
        capturedAt,
        warnings,
    };
}
//# sourceMappingURL=capture.js.map