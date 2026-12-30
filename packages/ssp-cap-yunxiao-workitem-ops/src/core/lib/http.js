import { requireToken, tokenFromFile } from './config.js';
import { BugError } from './errors.js';
const API_PREFIX = '/oapi/v1/projex';
const DEFAULT_GATEWAY = 'https://openapi-rdc.aliyuncs.com';
export function gatewayOf(config) {
    const raw = (config.host || '').trim();
    if (!raw)
        return DEFAULT_GATEWAY;
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
        const url = new URL(withScheme);
        if (/(^|\.)devops\.aliyun\.com$/i.test(url.hostname))
            return DEFAULT_GATEWAY;
        return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
    }
    catch {
        return withScheme.replace(/\/+$/, '');
    }
}
export function apiRoot(config) {
    const base = `${gatewayOf(config)}${API_PREFIX}`;
    const organization = (config.organizationId || '').trim();
    return organization ? `${base}/organizations/${encodeURIComponent(organization)}` : base;
}
export class YunxiaoApi {
    config;
    env;
    timeoutMs;
    token = '';
    constructor(config, env = process.env, timeoutMs = 20_000) {
        this.config = config;
        this.env = env;
        this.timeoutMs = timeoutMs;
    }
    get settings() {
        return this.config;
    }
    get(path) {
        return this.call('GET', path);
    }
    post(path, body) {
        return this.call('POST', path, body);
    }
    put(path, body) {
        return this.call('PUT', path, body);
    }
    async call(method, path, body) {
        const url = `${apiRoot(this.config)}${path}`;
        let token = this.token || requireToken(this.config, this.env);
        this.token = token;
        let response = await this.send(url, method, body, token);
        if (response.status === 401 || response.status === 403) {
            const fresh = tokenFromFile(this.config);
            if (fresh && fresh !== token) {
                token = fresh;
                this.token = token;
                response = await this.send(url, method, body, token);
            }
        }
        const text = await response.text();
        if (response.status === 401 || response.status === 403) {
            throw new BugError('missing_credential', `云效 ${method} ${path} 返回 ${response.status}：token 无效或已过期`, `换掉环境变量 ${this.config.tokenEnv}，或更新 ${this.config.envFile || 'credentials.envFile'} 后重试`);
        }
        if (!response.ok) {
            const safeDetail = redactSecret(errorDetail(text), token);
            throw new BugError('http_error', `云效 ${method} ${path} 返回 ${response.status}：${safeDetail}`, '检查配置中的 host / organizationId / projectId，以及 token 是否有该项目权限');
        }
        if (!text.trim())
            return { data: {}, headers: response.headers };
        try {
            return { data: JSON.parse(text), headers: response.headers };
        }
        catch {
            throw new BugError('parse_error', `云效返回的不是 JSON：${tail(text, 200)}`);
        }
    }
    async send(url, method, body, token) {
        try {
            return await fetch(url, {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'x-yunxiao-token': token,
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        }
        catch (error) {
            const message = redactSecret(error instanceof Error ? error.message : String(error), token);
            throw new BugError('http_error', `连不上云效（${hostOf(url)}）：${message}`, '检查网络/代理，以及 yunxiao.host 是否写成了网页域名');
        }
    }
}
function hostOf(url) {
    try {
        return new URL(url).host;
    }
    catch {
        return url;
    }
}
function errorDetail(text) {
    try {
        const parsed = JSON.parse(text);
        const message = parsed.errorMessage ?? parsed.errorMsg ?? parsed.message;
        const code = parsed.errorCode;
        if (typeof message === 'string' && message.trim()) {
            return typeof code === 'string' && code.trim() ? `${message}（${code}）` : message;
        }
    }
    catch {
    }
    return tail(text, 300);
}
function tail(text, limit) {
    const trimmed = (text ?? '').trim();
    return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`;
}

function redactSecret(text, secret) {
    let out = String(text ?? '');
    if (secret && secret.length > 0) out = out.split(secret).join('[REDACTED]');
    return out;
}
