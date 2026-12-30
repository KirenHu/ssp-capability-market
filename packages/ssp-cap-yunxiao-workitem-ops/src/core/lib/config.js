import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
const _vreq = createRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url));
const { parse: parseYaml } = _vreq('yaml');
import { BugError } from './errors.js';
export const DEFAULT_CONFIG_FILE = '';
export function expandHome(p) {
    const value = (p ?? '').trim();
    if (!value)
        return '';
    if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
        throw new BugError('bad_config', '禁止读取宿主机主目录路径，请使用租户 --data 目录内路径');
    }
    return value;
}
let fileCache = null;
function readFileShape(file) {
    let mtimeMs = 0;
    try {
        mtimeMs = statSync(file).mtimeMs;
    }
    catch {
        return {};
    }
    if (fileCache && fileCache.file === file && fileCache.mtimeMs === mtimeMs)
        return fileCache.data;
    let parsed;
    try {
        parsed = parseYaml(readFileSync(file, 'utf8'));
    }
    catch (error) {
        throw new BugError('bad_config', `配置文件读不了：${file}（${error.message}）`, '检查 YAML 缩进与语法；暂时删掉它也能跑，只是全用默认值');
    }
    const data = (parsed && typeof parsed === 'object' ? parsed : {});
    fileCache = { file, mtimeMs, data };
    return data;
}
function pickText(value, fallback) {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
export function loadConfig(options = {}) {
    const file = expandHome(options.configFile ?? '');
    const fromFile = file ? readFileShape(file) : {};
    const overrides = options.overrides ?? {};
    const credentials = { ...(fromFile.credentials ?? {}), ...(overrides.credentials ?? {}) };
    const defaults = { ...(fromFile.defaults ?? {}), ...(overrides.defaults ?? {}) };
    const statuses = {};
    for (const [name, id] of Object.entries(fromFile.statuses ?? {})) {
        if (name && id !== undefined && id !== null)
            statuses[name] = String(id);
    }
    return {
        file: fileCache?.file ?? null,
        host: pickText(overrides.host ?? fromFile.host, 'https://openapi-rdc.aliyuncs.com'),
        organizationId: pickText(overrides.organizationId ?? fromFile.organizationId, ''),
        projectId: pickText(overrides.projectId ?? fromFile.projectId, ''),
        spaceType: pickText(overrides.spaceType ?? fromFile.spaceType, 'Project'),
        category: pickText(overrides.category ?? fromFile.category, 'Bug'),
        statusField: pickText(overrides.statusField ?? fromFile.statusField, 'status'),
        statuses,
        tokenEnv: pickText(credentials.tokenEnv, 'YUNXIAO_TOKEN'),
        envFile: expandHome(pickText(credentials.envFile, '')),
        defaultStatus: typeof defaults.status === 'string' ? defaults.status : '',
        defaultLimit: clampNumber(defaults.limit, 1, 100, 20),
        maxScan: clampNumber(defaults.maxScan, 1, 2000, 500),
        writeEnabled: (overrides.write?.enabled ?? fromFile.write?.enabled) === true,
        writeDefaultStatus: pickText(overrides.write?.defaultStatus ?? fromFile.write?.defaultStatus, '处理中'),
    };
}
function clampNumber(value, min, max, fallback) {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(number))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(number)));
}
export function readEnvFile(file) {
    const values = {};
    if (!file)
        return values;
    let text = '';
    try {
        text = readFileSync(file, 'utf8');
    }
    catch {
        return values;
    }
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || !line.includes('='))
            continue;
        const index = line.indexOf('=');
        const key = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '');
        if (key)
            values[key] = value;
    }
    return values;
}
export function tokenFromFile(config) {
    return (readEnvFile(config.envFile)[config.tokenEnv] ?? '').trim();
}
export function requireToken(config, env) {
    const fromEnv = (env[config.tokenEnv] ?? '').trim();
    const token = fromEnv || tokenFromFile(config);
    if (!token) {
        throw new BugError('missing_credential', `没有云效 token：环境变量 ${config.tokenEnv} 为空，envFile 也没读到值`, `export ${config.tokenEnv}=... 后重试，或把 ${config.tokenEnv}=xxx 写进 ${config.envFile || '<dataDir>/yunxiao.yml 的 credentials.envFile'}`);
    }
    return token;
}
export function requireProject(config) {
    if (!config.projectId) {
        throw new BugError('no_config', '配置缺 projectId，列表和"编号→内部 id"搜索都做不了', '在 <dataDir>/yunxiao.yml 填 projectId（云效项目 id，工单链接里能看到）');
    }
    return config.projectId;
}
