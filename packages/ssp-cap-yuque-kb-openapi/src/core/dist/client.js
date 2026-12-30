/**
 * 语雀 OpenAPI 客户端
 *
 * 封装了鉴权（X-Auth-Token）、超时、错误处理。
 * 所有方法返回语雀原始响应中的 data 字段。
 *
 * 端点设计参考官方 yuque-mcp-server 实现：
 * - 知识库/文档标识支持数字 ID 或 namespace（group/book_slug）
 * - namespace 中的斜杠直接作为路径分隔符，不需要 URL 编码
 * - 文档正文推荐使用 YMD API（/yfm/docs）返回标准 Markdown
 *
 * @example
 * const client = new YuqueClient({ token: 'xxx' })
 * const user = await client.getUser()
 */
export class YuqueClient {
    baseUrl;
    token;
    timeoutMs;
    fetchImpl;
    constructor(config) {
        if (!config.token || !config.token.trim()) {
            throw new Error('[yuque] token is required. Get one at https://www.yuque.com/settings/tokens');
        }
        this.token = config.token.trim();
        this.baseUrl = (config.baseUrl ?? 'https://www.yuque.com/api/v2').replace(/\/+$/, '');
        this.timeoutMs = config.timeoutMs ?? 30_000;
        this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    }
    /** 底层 HTTP 请求，统一处理鉴权、超时、错误解析 */
    async request(method, path, body) {
        const url = `${this.baseUrl}${path}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const res = await this.fetchImpl(url, {
                method,
                headers: {
                    'X-Auth-Token': this.token,
                    'Content-Type': 'application/json',
                    'User-Agent': 'ssp-yuque-kb-openapi/1.0.0',
                    Accept: 'application/json',
                },
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal: controller.signal,
            });
            const text = await res.text();
            let json;
            const scrub = (v) => String(v ?? '').split(this.token).join('[REDACTED]');
            try {
                json = text ? JSON.parse(text) : {};
            }
            catch {
                const err = new Error(`[yuque] ${method} ${path} → non-JSON response (HTTP ${res.status}): ${scrub(text.slice(0, 300))}`);
                err.code = 'E_UPSTREAM_NON_JSON';
                err.status = res.status;
                err.retryable = res.status >= 500 || res.status === 429;
                throw err;
            }
            if (!res.ok) {
                const msg = scrub((typeof json === 'object' && (json.message || json.errors?.[0]?.message)) || `HTTP ${res.status}`);
                const err = new Error(`[yuque] ${method} ${path} → ${msg}`);
                err.code = res.status === 401 || res.status === 403 ? 'E_AUTH_FAILED' : (res.status === 429 ? 'E_RATE_LIMITED' : 'E_UPSTREAM_HTTP');
                err.status = res.status;
                err.retryable = res.status === 429 || res.status >= 500;
                throw err;
            }
            return json;
        }
        catch (err) {
            if (err instanceof Error && err.name === 'AbortError') {
                const e = new Error(`[yuque] ${method} ${path} → request timed out after ${this.timeoutMs}ms`);
                e.code = 'E_TIMEOUT';
                throw e;
            }
            if (err instanceof Error && this.token && err.message.includes(this.token)) {
                err.message = err.message.split(this.token).join('[REDACTED]');
            }
            throw err;
        }
        finally {
            clearTimeout(timer);
        }
    }
    // ═══════════════════════════════════════
    //  User
    // ═══════════════════════════════════════
    /** 获取当前授权用户信息（可用于验证 token 有效性，也用于获取 login 以列出知识库） */
    getUser() {
        return this.request('GET', '/user');
    }
    // ═══════════════════════════════════════
    //  Search
    // ═══════════════════════════════════════
    /**
     * 搜索语雀内容
     * @param query 搜索关键词
     * @param type 搜索类型：doc（文档）或 repo（知识库）
     * @param page 页码，从 1 开始
     */
    search(query, type, page) {
        const params = { q: query };
        if (type)
            params.type = type;
        if (page !== undefined)
            params.page = page;
        return this.request('GET', `/search${buildQuery(params)}`);
    }
    // ═══════════════════════════════════════
    //  Repo (知识库 / Book)
    // ═══════════════════════════════════════
    /**
     * 列出指定用户的知识库
     * @param login 用户 login（用户名），不传时需先调用 getUser 获取
     * @param options 分页参数
     */
    listUserRepos(login, options) {
        return this.request('GET', `/users/${login}/repos${buildQuery(options)}`);
    }
    /**
     * 获取知识库详情
     * @param repoId 知识库数字 ID 或 namespace（如 "user/book_slug"）
     */
    getRepo(repoId) {
        return this.request('GET', `/repos/${repoId}`);
    }
    /** 创建知识库 */
    createUserRepo(login, data) {
        return this.request('POST', `/users/${login}/repos`, data);
    }
    /** 更新知识库 */
    updateRepo(repoId, data) {
        return this.request('PUT', `/repos/${repoId}`, data);
    }
    // ═══════════════════════════════════════
    //  Doc (文档)
    // ═══════════════════════════════════════
    /**
     * 列出知识库下的文档（仅返回元信息，不含正文）
     * @param repoId 知识库 ID 或 namespace
     */
    listDocs(repoId, options) {
        return this.request('GET', `/repos/${repoId}/docs${buildQuery(options)}`);
    }
    /**
     * 获取文档详情（legacy API，返回 lake/html 格式正文）
     * 推荐使用 getYmdDoc 获取标准 Markdown
     * @param repoId 知识库 ID 或 namespace
     * @param docId 文档数字 ID 或 slug
     */
    getDoc(repoId, docId) {
        return this.request('GET', `/repos/${repoId}/docs/${docId}`);
    }
    /**
     * 获取文档正文（YMD/YFM 兼容 Markdown API，推荐使用）
     * 返回标准 Markdown 格式的正文，比 legacy API 的 lake 格式更通用
     * @param docId 文档数字 ID（YMD API 只接受数字 ID，slug 需先通过 getDoc 解析）
     */
    getYmdDoc(docId) {
        return this.request('GET', `/yfm/docs${buildQuery({ doc_id: docId })}`);
    }
    /** 创建文档（legacy API） */
    createDoc(repoId, data) {
        return this.request('POST', `/repos/${repoId}/docs`, data);
    }
    /** 更新文档（legacy API） */
    updateDoc(repoId, docId, data) {
        return this.request('PUT', `/repos/${repoId}/docs/${docId}`, data);
    }
    /**
     * 更新文档正文（YMD/YFM 兼容 Markdown API，推荐使用）
     * 注意：YMD API 只能更新正文，不能同时更新 title/slug/public 等元数据
     * @param docId 文档数字 ID
     * @param yfm Markdown 格式的正文
     */
    updateYmdDoc(docId, yfm) {
        return this.request('PUT', '/yfm/docs', {
            doc_id: docId,
            yfm,
        });
    }
    /** 删除文档 */
    deleteDoc(repoId, docId) {
        return this.request('DELETE', `/repos/${repoId}/docs/${docId}`);
    }
    // ═══════════════════════════════════════
    //  TOC (目录)
    // ═══════════════════════════════════════
    /** 获取知识库目录 */
    getToc(repoId) {
        return this.request('GET', `/repos/${repoId}/toc`);
    }
    /**
     * 更新知识库目录
     * @param repoId 知识库 ID 或 namespace
     * @param data JSON 字符串格式的目录操作指令（如 appendNode/removeNode/sortNode）
     */
    updateToc(repoId, data) {
        return this.request('PUT', `/repos/${repoId}/toc`, JSON.parse(data));
    }
    // ═══════════════════════════════════════
    //  辅助方法
    // ═══════════════════════════════════════
    /**
     * 通过 slug 解析文档数字 ID（YMD API 只接受数字 ID）
     * @param repoId 知识库 ID 或 namespace
     * @param docIdOrSlug 文档数字 ID 或 slug
     * @returns 文档数字 ID
     */
    async resolveDocId(repoId, docIdOrSlug) {
        if (typeof docIdOrSlug === 'number')
            return docIdOrSlug;
        const doc = await this.getDoc(repoId, docIdOrSlug);
        return doc.data.id;
    }
}
// ── 工具：构建查询字符串 ──
function buildQuery(params) {
    if (!params)
        return '';
    const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
    if (entries.length === 0)
        return '';
    const sp = new URLSearchParams();
    for (const [k, v] of entries)
        sp.set(k, String(v));
    return `?${sp.toString()}`;
}
//# sourceMappingURL=client.js.map