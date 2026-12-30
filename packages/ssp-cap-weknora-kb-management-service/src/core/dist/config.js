/** Plugin configuration: Schemastery schema, defaults, env loader, and load-time validation. */
import path from 'node:path';
/**
 * Default per-tool registration switches.
 * Only the 9 core inspection/ingestion/search tools start enabled to keep prompt schema size small
 * and keep destructive/overwrite/tag/KB-mutation actions opt-in.
 */
export const DEFAULT_TOOL_TOGGLES = {
    listKnowledgeBases: true,
    search: true,
    listDocuments: true,
    getDocument: true,
    uploadFile: true,
    importUrl: true,
    saveMarkdown: true,
    reparseDocument: false,
    deleteDocument: false,
    listTags: false,
    createTag: false,
    updateTag: false,
    deleteTag: false,
    setDocumentTags: false,
    listChunks: true,
    getChunk: true,
    updateChunk: false,
    deleteChunk: false,
    getKnowledgeBase: false,
    createKnowledgeBase: false,
    updateKnowledgeBase: false,
    deleteKnowledgeBase: false,
    getDocumentStages: false,
    chunkerPreview: false,
    moveDocuments: false,
    downloadDocuments: false,
    faqRead: false,
    faqWrite: false,
    listFolders: false,
    moveDocumentsToFolder: false,
};
const KNOWN_TOOL_TOGGLE_KEYS = new Set(Object.keys(DEFAULT_TOOL_TOGGLES));
const DEFAULTS = {
    baseUrl: 'http://localhost:8080/api/v1',
    maxUploadBytes: 50 * 1024 * 1024,
    requestTimeoutMs: 30_000,
    uploadTimeoutMs: 120_000,
    pollIntervalMs: 2_000,
    pollTimeoutMs: 120_000,
    toolPrefix: 'weknora_admin',
};
const API_ROOT = /\/api\/v\d+$/;
const TOOL_PREFIX = /^[a-z][a-z0-9_]*$/;
export const Config = null;
/** Thrown when a patch row, UI form, or env config configures this plugin in a way it cannot serve. */
export class ConfigError extends Error {
    constructor(violations) {
        super(`ssp-weknora-admin configuration is invalid:\n  - ${violations.join('\n  - ')}`);
        this.name = 'ConfigError';
    }
}
/** Normalize a WeKnora base URL to an `/api/vN` root. */
export function normalizeBaseUrl(raw) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    return API_ROOT.test(trimmed) ? trimmed : `${trimmed}/api/v1`;
}
function positiveInt(value, field, violations) {
    if (value === undefined)
        return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        violations.push(`${field} must be a positive number, received ${JSON.stringify(value)}`);
        return undefined;
    }
    return Math.floor(value);
}
function stringList(value, field, violations) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
        violations.push(`${field} must be an array of non-empty strings`);
        return undefined;
    }
    return value.map(entry => entry.trim());
}
function optionalString(value, field, violations) {
    if (value === undefined || value === null || value === '')
        return undefined;
    if (typeof value !== 'string') {
        violations.push(`${field} must be a string`);
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
}
function toggle(value, field, fallback, violations) {
    if (value === undefined)
        return fallback;
    if (typeof value !== 'boolean') {
        violations.push(`${field} must be a boolean`);
        return fallback;
    }
    return value;
}
function parseCsvEnv(raw) {
    if (raw === undefined || raw.trim() === '')
        return undefined;
    const items = raw.split(',').map(entry => entry.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
}
/**
 * Build a `Config` object from environment variables (used by the stdio MCP
 * server, CLI entrypoints, and as fallback inside `resolveConfig`).
 */
export function configFromEnv(env = process.env) {
    const cfg = {};
    if (env['WEKNORA_BASE_URL']?.trim())
        cfg.baseUrl = env['WEKNORA_BASE_URL'].trim();
    if (env['WEKNORA_ADMIN_API_KEY']?.trim())
        cfg.apiKey = env['WEKNORA_ADMIN_API_KEY'].trim();
    if (env['WEKNORA_ADMIN_TENANT_ID']?.trim())
        cfg.tenantId = env['WEKNORA_ADMIN_TENANT_ID'].trim();
    if (env['WEKNORA_ADMIN_DEFAULT_KB_ID']?.trim()) {
        cfg.defaultKnowledgeBaseId = env['WEKNORA_ADMIN_DEFAULT_KB_ID'].trim();
    }
    const allowedKbs = parseCsvEnv(env['WEKNORA_ADMIN_ALLOWED_KB_IDS']);
    if (allowedKbs !== undefined)
        cfg.allowedKnowledgeBaseIds = allowedKbs;
    const allowedRoots = parseCsvEnv(env['WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS']);
    if (allowedRoots !== undefined)
        cfg.allowedUploadRoots = allowedRoots;
    if (env['WEKNORA_ADMIN_ALLOW_PRIVATE_URLS'] === 'true') {
        cfg.allowPrivateImportUrls = true;
    }
    if (env['WEKNORA_ADMIN_TOOL_PREFIX']?.trim())
        cfg.toolPrefix = env['WEKNORA_ADMIN_TOOL_PREFIX'].trim();
    const tools = {};
    let hasTools = false;
    if (env['WEKNORA_ADMIN_ENABLE_TAGS'] === 'true') {
        tools.listTags = true;
        tools.createTag = true;
        tools.updateTag = true;
        tools.setDocumentTags = true;
        hasTools = true;
    }
    if (env['WEKNORA_ADMIN_ENABLE_MAINTENANCE'] === 'true') {
        tools.reparseDocument = true;
        tools.updateChunk = true;
        tools.getKnowledgeBase = true;
        hasTools = true;
    }
    if (env['WEKNORA_ADMIN_ENABLE_DESTRUCTIVE'] === 'true') {
        tools.deleteDocument = true;
        tools.deleteChunk = true;
        tools.deleteTag = true;
        hasTools = true;
    }
    if (env['WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT'] === 'true') {
        tools.getKnowledgeBase = true;
        tools.createKnowledgeBase = true;
        tools.updateKnowledgeBase = true;
        hasTools = true;
    }
    if (env['WEKNORA_ADMIN_ENABLE_DELETE_KB'] === 'true') {
        tools.deleteKnowledgeBase = true;
        hasTools = true;
    }
    const rawToolsJson = env['WEKNORA_ADMIN_TOOLS_JSON']?.trim();
    if (rawToolsJson) {
        let parsed;
        try {
            parsed = JSON.parse(rawToolsJson);
        }
        catch {
            throw new ConfigError(['WEKNORA_ADMIN_TOOLS_JSON must be valid JSON']);
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new ConfigError(['WEKNORA_ADMIN_TOOLS_JSON must be a JSON object of tool toggles']);
        }
        Object.assign(tools, parsed);
        hasTools = true;
    }
    if (hasTools)
        cfg.tools = tools;
    return cfg;
}
/**
 * Apply env fallbacks, defaults, and reject an unusable configuration while
 * the plugin loads, so misconfigurations surface at boot instead of inside a
 * model tool call.
 */
export function resolveConfig(raw, options = {}) {
    const violations = [];
    const config = raw ?? {};
    if (typeof config !== 'object' || Array.isArray(config)) {
        throw new ConfigError(['config must be an object']);
    }
    const envCfg = options.env === false ? {} : configFromEnv(options.env ?? process.env);
    const baseUrlInput = optionalString(config.baseUrl, 'baseUrl', violations)
        ?? envCfg.baseUrl
        ?? DEFAULTS.baseUrl;
    let baseUrl = DEFAULTS.baseUrl;
    try {
        const url = new URL(normalizeBaseUrl(baseUrlInput));
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            violations.push(`baseUrl must use http or https, received ${url.protocol}`);
        }
        baseUrl = url.toString().replace(/\/+$/, '');
    }
    catch {
        violations.push(`baseUrl must be an absolute URL, received ${JSON.stringify(baseUrlInput)}`);
    }
    const beforeApiKeyViolations = violations.length;
    const rawApiKey = optionalString(config.apiKey, 'apiKey', violations);
    const hadApiKeyTypeError = violations.length > beforeApiKeyViolations;
    const apiKey = rawApiKey ?? envCfg.apiKey;
    if (apiKey === undefined && !hadApiKeyTypeError) {
        violations.push('apiKey is required (configure apiKey in plugin settings or set WEKNORA_ADMIN_API_KEY)');
    }
    const tenantId = optionalString(config.tenantId, 'tenantId', violations) ?? envCfg.tenantId;
    const defaultKnowledgeBaseId = optionalString(config.defaultKnowledgeBaseId, 'defaultKnowledgeBaseId', violations)
        ?? envCfg.defaultKnowledgeBaseId;
    const toolPrefix = optionalString(config.toolPrefix, 'toolPrefix', violations)
        ?? envCfg.toolPrefix
        ?? DEFAULTS.toolPrefix;
    if (!TOOL_PREFIX.test(toolPrefix)) {
        violations.push(`toolPrefix must match ${String(TOOL_PREFIX)}, received ${JSON.stringify(toolPrefix)}`);
    }
    const rawToolsVal = config.tools;
    const rawToolsValid = rawToolsVal === undefined
        || (typeof rawToolsVal === 'object' && rawToolsVal !== null && !Array.isArray(rawToolsVal));
    if (!rawToolsValid) {
        violations.push('tools must be an object of booleans');
    }
    const rawTools = rawToolsValid && rawToolsVal !== undefined ? rawToolsVal : {};
    const envTools = (envCfg.tools ?? {});
    const mergedRawTools = {
        ...envTools,
        ...rawTools,
    };
    for (const key of Object.keys(mergedRawTools)) {
        if (!KNOWN_TOOL_TOGGLE_KEYS.has(key)) {
            violations.push(`unknown tool toggle "tools.${key}"`);
        }
    }
    const allowedKnowledgeBaseIds = config.allowedKnowledgeBaseIds !== undefined
        ? (stringList(config.allowedKnowledgeBaseIds, 'allowedKnowledgeBaseIds', violations) ?? [])
        : (envCfg.allowedKnowledgeBaseIds ?? []);
    if (defaultKnowledgeBaseId !== undefined
        && allowedKnowledgeBaseIds.length > 0
        && !allowedKnowledgeBaseIds.includes(defaultKnowledgeBaseId)) {
        violations.push(`defaultKnowledgeBaseId (${JSON.stringify(defaultKnowledgeBaseId)}) must be included in allowedKnowledgeBaseIds`);
    }
    const rawRoots = config.allowedUploadRoots !== undefined
        ? (stringList(config.allowedUploadRoots, 'allowedUploadRoots', violations) ?? [])
        : (envCfg.allowedUploadRoots ?? []);
    const allowedUploadRoots = rawRoots.map(root => path.resolve(root));
    const allowPrivateImportUrls = config.allowPrivateImportUrls !== undefined
        ? toggle(config.allowPrivateImportUrls, 'allowPrivateImportUrls', false, violations)
        : (envCfg.allowPrivateImportUrls ?? false);
    const resolvedToggle = (key) => {
        const candidate = rawTools[key] !== undefined ? rawTools[key] : envTools[key];
        return toggle(candidate, `tools.${key}`, DEFAULT_TOOL_TOGGLES[key], violations);
    };
    const resolved = {
        baseUrl,
        apiKey: apiKey ?? '',
        tenantId,
        defaultKnowledgeBaseId,
        allowedKnowledgeBaseIds,
        allowedUploadRoots,
        allowPrivateImportUrls,
        maxUploadBytes: positiveInt(config.maxUploadBytes, 'maxUploadBytes', violations) ?? DEFAULTS.maxUploadBytes,
        requestTimeoutMs: positiveInt(config.requestTimeoutMs, 'requestTimeoutMs', violations) ?? DEFAULTS.requestTimeoutMs,
        uploadTimeoutMs: positiveInt(config.uploadTimeoutMs, 'uploadTimeoutMs', violations) ?? DEFAULTS.uploadTimeoutMs,
        pollIntervalMs: positiveInt(config.pollIntervalMs, 'pollIntervalMs', violations) ?? DEFAULTS.pollIntervalMs,
        pollTimeoutMs: positiveInt(config.pollTimeoutMs, 'pollTimeoutMs', violations) ?? DEFAULTS.pollTimeoutMs,
        toolPrefix,
        tools: {
            listKnowledgeBases: resolvedToggle('listKnowledgeBases'),
            search: resolvedToggle('search'),
            listDocuments: resolvedToggle('listDocuments'),
            getDocument: resolvedToggle('getDocument'),
            uploadFile: resolvedToggle('uploadFile'),
            importUrl: resolvedToggle('importUrl'),
            saveMarkdown: resolvedToggle('saveMarkdown'),
            reparseDocument: resolvedToggle('reparseDocument'),
            deleteDocument: resolvedToggle('deleteDocument'),
            listTags: resolvedToggle('listTags'),
            createTag: resolvedToggle('createTag'),
            updateTag: resolvedToggle('updateTag'),
            deleteTag: resolvedToggle('deleteTag'),
            setDocumentTags: resolvedToggle('setDocumentTags'),
            listChunks: resolvedToggle('listChunks'),
            getChunk: resolvedToggle('getChunk'),
            updateChunk: resolvedToggle('updateChunk'),
            deleteChunk: resolvedToggle('deleteChunk'),
            getKnowledgeBase: resolvedToggle('getKnowledgeBase'),
            createKnowledgeBase: resolvedToggle('createKnowledgeBase'),
            updateKnowledgeBase: resolvedToggle('updateKnowledgeBase'),
            deleteKnowledgeBase: resolvedToggle('deleteKnowledgeBase'),
            getDocumentStages: resolvedToggle('getDocumentStages'),
            chunkerPreview: resolvedToggle('chunkerPreview'),
            moveDocuments: resolvedToggle('moveDocuments'),
            downloadDocuments: resolvedToggle('downloadDocuments'),
            faqRead: resolvedToggle('faqRead'),
            faqWrite: resolvedToggle('faqWrite'),
            listFolders: resolvedToggle('listFolders'),
            moveDocumentsToFolder: resolvedToggle('moveDocumentsToFolder'),
        },
    };
    if (!Object.values(resolved.tools).some(Boolean)) {
        violations.push('at least one tool must stay enabled; remove the plugin row instead of disabling all of them');
    }
    if (violations.length > 0)
        throw new ConfigError(violations);
    return resolved;
}
//# sourceMappingURL=config.js.map