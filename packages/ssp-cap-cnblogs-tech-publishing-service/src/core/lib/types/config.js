/**
 * Configuration, path resolution, and the token sources this plugin accepts.
 *
 * No settings-namespace dependency: the state file and the token file are small
 * files the plugin owns, so a setup survives profile changes and can be edited
 * by hand without a running harness.
 * @module ssp-cnblogs/config
 */
import { join, resolve } from 'node:path';
export function expandHomePath(input) {
    if (input === '~' || input.startsWith('~/') || input.startsWith('~\\')) {
        throw new Error('Home directory expansion is forbidden; pass a path strictly inside --data');
    }
    return input;
}
export function resolveStateDir(config) {
    if (config && typeof config.stateDir === 'string' && config.stateDir.trim().length > 0) {
        return resolve(expandHomePath(config.stateDir));
    }
    throw new Error('stateDir must be explicitly bound inside --data');
}
/** The state document path. */
export function resolveStatePath(config, env = process.env) {
    return join(resolveStateDir(config, env), 'state.json');
}
/** The PAT file path: `tokenFile` when set, otherwise `<stateDir>/token`. */
export function resolveTokenPath(config, env = process.env) {
    if (config.tokenFile !== undefined && config.tokenFile.trim().length > 0) {
        return resolve(expandHomePath(config.tokenFile));
    }
    return join(resolveStateDir(config, env), 'token');
}
/** Complete defaults, so direct instantiation never reads `undefined` knobs. */
export const DEFAULTS = {
    enabled: true,
    token: '',
    tokenFile: '',
    stateDir: '',
    blogBackend: 'https://write.cnblogs.com/api',
    openapi: 'https://api.cnblogs.com/api',
    timeoutMs: 30_000,
    maxBodyChars: 200_000,
    maxUploadBytes: 10_485_760,
    extractImages: true,
    extractWebImages: false,
    keepFrontMatter: false,
    defaultStatus: 'draft',
    defaultAccess: 'public',
    promptSection: true,
};
/** Merge a partial configuration over the defaults, normalizing the enum-like knobs. */
export function resolveConfig(raw) {
    const source = raw ?? {};
    const merged = {
        ...DEFAULTS,
        ...source,
        defaultStatus: normalizeStatus(source.defaultStatus) ?? DEFAULTS.defaultStatus,
        defaultAccess: normalizeAccess(source.defaultAccess) ?? DEFAULTS.defaultAccess,
    };
    return merged;
}
/** Accept `draft` / `publish` (and the obvious aliases); return undefined for anything else. */
export function normalizeStatus(value) {
    if (typeof value !== 'string')
        return undefined;
    const lowered = value.trim().toLowerCase();
    if (lowered === 'draft')
        return 'draft';
    if (lowered === 'publish' || lowered === 'published' || lowered === 'public')
        return 'publish';
    return undefined;
}
/** Accept `public` / `login` / `owner` (and `private` as a synonym of owner). */
export function normalizeAccess(value) {
    if (typeof value !== 'string')
        return undefined;
    const lowered = value.trim().toLowerCase();
    if (lowered === 'public' || lowered === 'all' || lowered === 'everyone')
        return 'public';
    if (lowered === 'login' || lowered === 'authenticated' || lowered === 'signed-in')
        return 'login';
    if (lowered === 'owner' || lowered === 'private' || lowered === 'self')
        return 'owner';
    return undefined;
}
/** A PAT is an opaque token; OAuth access tokens are JWTs and contain dots. */
export function looksLikePat(token) {
    return token.includes('.') === false;
}
/** Reject a token that cannot be a PAT or an OAuth access token. */
export function assertTokenShape(token) {
    const trimmed = token.trim();
    if (trimmed.length < 20)
        throw new Error('a cnblogs personal access token is at least 20 characters long');
    if (/\s/.test(trimmed))
        throw new Error('the token must not contain whitespace');
    if (trimmed.length > 4096)
        throw new Error('the token is too long to be a cnblogs token');
    return trimmed;
}
//# sourceMappingURL=config.js.map