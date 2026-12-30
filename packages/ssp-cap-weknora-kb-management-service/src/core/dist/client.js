/**
 * Decoupled WeKnora REST client for ingestion, document status, chunk editing,
 * tag administration, and knowledge base management.
 * Kept independent of DeepSeek Harness (`harness.ts`) so it can also back a CLI or MCP server.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
/** Raised for any non-2xx response (other than handled 409 duplicates) or transport failure. */
export class WeknoraApiError extends Error {
    status;
    code;
    constructor(message, status, code) {
        super(message);
        this.name = 'WeknoraApiError';
        this.status = status;
        this.code = code;
    }
}
const TERMINAL_PARSE_STATUSES = new Set(['completed', 'failed', 'cancelled', 'deleting']);
function snippet(body) {
    const collapsed = body.replace(/\s+/g, ' ').trim();
    return collapsed.length > 300 ? `${collapsed.slice(0, 300)}…` : collapsed;
}
function parseEnvelope(body) {
    try {
        const parsed = JSON.parse(body);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch {
        // Non-JSON response (for example an HTML error page from a reverse proxy).
    }
    return undefined;
}
function reasonOf(body, parsed) {
    if (parsed !== undefined) {
        if (typeof parsed.error === 'string' && parsed.error !== '')
            return parsed.error;
        if (typeof parsed.error === 'object'
            && parsed.error !== null
            && 'message' in parsed.error
            && typeof parsed.error.message === 'string') {
            return parsed.error.message;
        }
        if (typeof parsed.message === 'string' && parsed.message !== '')
            return parsed.message;
    }
    return snippet(body);
}
function deadline(signal, timeoutMs) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}
function sleep(ms, signal) {
    if (signal.aborted)
        return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
export class WeknoraAdminClient {
    config;
    fetchImpl;
    constructor(config, fetchImpl = globalThis.fetch) {
        this.config = config;
        this.fetchImpl = fetchImpl;
    }
    authHeaders(extra) {
        const headers = {
            Accept: 'application/json',
            ...extra,
        };
        if (this.config.apiKey !== '')
            headers['X-API-Key'] = this.config.apiKey;
        if (this.config.tenantId !== undefined)
            headers['X-Tenant-ID'] = this.config.tenantId;
        return headers;
    }
    url(pathName, query) {
        const url = new URL(`${this.config.baseUrl}${pathName}`);
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value === undefined)
                continue;
            if (Array.isArray(value)) {
                for (const item of value) {
                    url.searchParams.append(key, item);
                }
            }
            else {
                url.searchParams.set(key, String(value));
            }
        }
        return url.toString();
    }
    async request(method, pathName, options, signal) {
        const timeoutMs = options.timeoutMs ?? this.config.requestTimeoutMs;
        const headers = options.formData !== undefined
            ? this.authHeaders()
            : this.authHeaders({ 'Content-Type': 'application/json' });
        const body = options.formData ?? (options.json !== undefined ? JSON.stringify(options.json) : undefined);
        let response;
        try {
            response = await this.fetchImpl(this.url(pathName, options.query), {
                method,
                headers,
                ...(body !== undefined ? { body } : {}),
                signal: deadline(signal, timeoutMs),
            });
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            const detail = error instanceof Error ? error.message : String(error);
            throw new WeknoraApiError(`${method} ${pathName} failed: ${detail}`);
        }
        const rawBody = await response.text();
        const parsed = parseEnvelope(rawBody);
        if (options.allowConflictData
            && response.status === 409
            && parsed?.data !== undefined
            && typeof parsed.data === 'object'
            && parsed.data !== null
            && typeof parsed.data.id === 'string') {
            return { envelope: parsed, status: response.status };
        }
        if (!response.ok) {
            const reason = reasonOf(rawBody, parsed);
            const code = typeof parsed?.code === 'string' ? parsed.code : undefined;
            throw new WeknoraApiError(`${method} ${pathName} returned HTTP ${response.status}${reason !== '' ? `: ${reason}` : ''}`, response.status, code);
        }
        if (parsed === undefined) {
            throw new WeknoraApiError(`${method} ${pathName} returned invalid JSON`, response.status);
        }
        return { envelope: parsed, status: response.status };
    }
    /** `GET /knowledge-bases/:id/knowledge` */
    async listDocuments(kbId, opts, signal) {
        const query = {
            page: opts.page,
            page_size: opts.pageSize,
            parse_status: opts.parseStatus,
            tag_ids: opts.tagIds !== undefined && opts.tagIds.length > 0 ? opts.tagIds.join(',') : undefined,
            keyword: opts.keyword,
            file_type: opts.fileType,
            source: opts.source,
            folder_path: opts.folderPath,
            folder_recursive: opts.folderPath !== undefined ? opts.folderRecursive : undefined,
            sort_by: opts.sortBy,
            sort_order: opts.sortOrder,
        };
        const { envelope } = await this.request('GET', `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge`, { query }, signal);
        const items = Array.isArray(envelope.data) ? envelope.data : [];
        return {
            items,
            total: envelope.total ?? items.length,
            page: envelope.page ?? (opts.page ?? 1),
            pageSize: envelope.page_size ?? (opts.pageSize ?? 20),
        };
    }
    /** `GET /knowledge/:id` */
    async getDocument(knowledgeId, signal) {
        const { envelope } = await this.request('GET', `/knowledge/${encodeURIComponent(knowledgeId)}`, {}, signal);
        if (!envelope.data || typeof envelope.data !== 'object') {
            throw new WeknoraApiError(`GET /knowledge/${knowledgeId} returned no document payload`);
        }
        return envelope.data;
    }
    /** Poll `getDocument` until `parse_status` reaches a terminal state or `timeoutMs` expires. */
    async waitForDocument(knowledgeId, opts, signal) {
        const intervalMs = opts.intervalMs ?? this.config.pollIntervalMs;
        const timeoutMs = opts.timeoutMs ?? this.config.pollTimeoutMs;
        const endAt = Date.now() + timeoutMs;
        let doc = await this.getDocument(knowledgeId, signal);
        while (!TERMINAL_PARSE_STATUSES.has(doc.parse_status ?? '')) {
            const remaining = endAt - Date.now();
            if (remaining <= 0)
                return { document: doc, timedOut: true };
            await sleep(Math.min(intervalMs, remaining), signal);
            doc = await this.getDocument(knowledgeId, signal);
        }
        return { document: doc, timedOut: false };
    }
    /** `POST /knowledge-bases/:id/knowledge/file` */
    async uploadFile(kbId, opts, signal) {
        const bytes = await readFile(opts.filePath);
        const baseName = path.basename(opts.filePath);
        const form = new FormData();
        form.set('file', new Blob([bytes]), baseName);
        if (opts.fileName !== undefined && opts.fileName.trim() !== '') {
            form.set('fileName', opts.fileName.trim());
        }
        if (opts.tagIds !== undefined && opts.tagIds.length > 0) {
            form.set('tag_ids', opts.tagIds.join(','));
        }
        if (opts.enableMultimodel !== undefined) {
            form.set('enable_multimodel', opts.enableMultimodel ? 'true' : 'false');
        }
        if (opts.metadata !== undefined && Object.keys(opts.metadata).length > 0) {
            form.set('metadata', JSON.stringify(opts.metadata));
        }
        form.set('channel', opts.channel ?? 'api');
        const { envelope, status } = await this.request('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/file`, { formData: form, timeoutMs: this.config.uploadTimeoutMs, allowConflictData: true }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError('POST /knowledge/file returned no document payload', status);
        }
        return {
            document: envelope.data,
            duplicate: status === 409,
            message: envelope.message,
        };
    }
    /** `POST /knowledge-bases/:id/knowledge/url` */
    async importUrl(kbId, opts, signal) {
        const payload = {
            url: opts.url,
            channel: opts.channel ?? 'api',
        };
        if (opts.title !== undefined)
            payload['title'] = opts.title;
        if (opts.fileName !== undefined)
            payload['file_name'] = opts.fileName;
        if (opts.fileType !== undefined)
            payload['file_type'] = opts.fileType;
        if (opts.tagIds !== undefined && opts.tagIds.length > 0)
            payload['tag_ids'] = opts.tagIds;
        if (opts.enableMultimodel !== undefined)
            payload['enable_multimodel'] = opts.enableMultimodel;
        const { envelope, status } = await this.request('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/url`, { json: payload, timeoutMs: this.config.uploadTimeoutMs, allowConflictData: true }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError('POST /knowledge/url returned no document payload', status);
        }
        return {
            document: envelope.data,
            duplicate: status === 409,
            message: envelope.message,
        };
    }
    /** `POST /knowledge-bases/:id/knowledge/manual` */
    async createManualDocument(kbId, opts, signal) {
        const payload = {
            content: opts.content,
            status: opts.status ?? 'publish',
            channel: opts.channel ?? 'api',
        };
        if (opts.title !== undefined)
            payload['title'] = opts.title;
        if (opts.tagIds !== undefined && opts.tagIds.length > 0)
            payload['tag_ids'] = opts.tagIds;
        const { envelope } = await this.request('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/manual`, { json: payload }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError('POST /knowledge/manual returned no document payload');
        }
        return envelope.data;
    }
    /** `PUT /knowledge/manual/:id` */
    async updateManualDocument(knowledgeId, opts, signal) {
        const payload = {
            content: opts.content,
            status: opts.status ?? 'publish',
        };
        if (opts.title !== undefined)
            payload['title'] = opts.title;
        if (opts.tagIds !== undefined)
            payload['tag_ids'] = opts.tagIds;
        const { envelope } = await this.request('PUT', `/knowledge/manual/${encodeURIComponent(knowledgeId)}`, { json: payload }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError(`PUT /knowledge/manual/${knowledgeId} returned no document payload`);
        }
        return envelope.data;
    }
    /** `POST /knowledge/:id/reparse` */
    async reparseDocument(knowledgeId, signal) {
        const { envelope } = await this.request('POST', `/knowledge/${encodeURIComponent(knowledgeId)}/reparse`, { json: {} }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError(`POST /knowledge/${knowledgeId}/reparse returned no document payload`);
        }
        return envelope.data;
    }
    /** `DELETE /knowledge/:id` (async delete task) */
    async deleteDocument(knowledgeId, signal) {
        const { envelope } = await this.request('DELETE', `/knowledge/${encodeURIComponent(knowledgeId)}`, {}, signal);
        return {
            taskId: typeof envelope.data?.task_id === 'string' ? envelope.data.task_id : undefined,
            message: envelope.message,
        };
    }
    /** `POST /knowledge/batch-delete` (async batch delete task) */
    async batchDeleteDocuments(kbId, ids, signal) {
        const { envelope } = await this.request('POST', '/knowledge/batch-delete', { json: { kb_id: kbId, ids } }, signal);
        return {
            taskId: typeof envelope.data?.task_id === 'string' ? envelope.data.task_id : undefined,
            message: envelope.message,
        };
    }
    /** `GET /knowledge-bases/:id/tags` */
    async listTags(kbId, opts, signal) {
        const query = {
            page: opts.page,
            page_size: opts.pageSize,
            keyword: opts.keyword,
        };
        const { envelope } = await this.request('GET', `/knowledge-bases/${encodeURIComponent(kbId)}/tags`, { query }, signal);
        if (Array.isArray(envelope.data)) {
            return {
                items: envelope.data,
                total: envelope.total ?? envelope.data.length,
                page: envelope.page ?? (opts.page ?? 1),
                pageSize: envelope.page_size ?? (opts.pageSize ?? 50),
            };
        }
        const nested = envelope.data ?? {};
        const items = Array.isArray(nested.data) ? nested.data : [];
        return {
            items,
            total: nested.total ?? envelope.total ?? items.length,
            page: nested.page ?? envelope.page ?? (opts.page ?? 1),
            pageSize: nested.page_size ?? envelope.page_size ?? (opts.pageSize ?? 50),
        };
    }
    /** `POST /knowledge-bases/:id/tags` */
    async createTag(kbId, opts, signal) {
        const payload = { name: opts.name };
        if (opts.color !== undefined)
            payload['color'] = opts.color;
        if (opts.sortOrder !== undefined)
            payload['sort_order'] = opts.sortOrder;
        const { envelope } = await this.request('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/tags`, { json: payload }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError('POST /tags returned no tag payload');
        }
        return envelope.data;
    }
    /** `PUT /knowledge-bases/:id/tags/:tag_id` */
    async updateTag(kbId, tagId, opts, signal) {
        const payload = {};
        if (opts.name !== undefined)
            payload['name'] = opts.name;
        if (opts.color !== undefined)
            payload['color'] = opts.color;
        if (opts.sortOrder !== undefined)
            payload['sort_order'] = opts.sortOrder;
        const { envelope } = await this.request('PUT', `/knowledge-bases/${encodeURIComponent(kbId)}/tags/${encodeURIComponent(tagId)}`, { json: payload }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError(`PUT /tags/${tagId} returned no tag payload`);
        }
        return envelope.data;
    }
    /** Delete an unused tag. WeKnora rejects deletion while the tag is referenced. */
    async deleteTag(kbId, tagId, signal) {
        await this.request('DELETE', `/knowledge-bases/${encodeURIComponent(kbId)}/tags/${encodeURIComponent(tagId)}`, {}, signal);
    }
    /** `PUT /knowledge/tags` */
    async setDocumentTagsBatch({ kb_id, updates }, signal) {
        await this.request('PUT', '/knowledge/tags', { json: { kb_id, updates } }, signal);
    }
    /** `GET /chunks/:knowledge_id` */
    async listChunks(knowledgeId, opts, signal) {
        const query = {
            page: opts.page,
            page_size: opts.pageSize,
            chunk_type: opts.chunkTypes !== undefined && opts.chunkTypes.length > 0 ? opts.chunkTypes : undefined,
        };
        const { envelope } = await this.request('GET', `/chunks/${encodeURIComponent(knowledgeId)}`, { query }, signal);
        const items = Array.isArray(envelope.data) ? envelope.data : [];
        return {
            items,
            total: envelope.total ?? items.length,
            page: envelope.page ?? (opts.page ?? 1),
            pageSize: envelope.page_size ?? (opts.pageSize ?? 20),
        };
    }
    /** `GET /chunks/by-id/:id` */
    async getChunk(chunkId, signal) {
        const { envelope } = await this.request('GET', `/chunks/by-id/${encodeURIComponent(chunkId)}`, {}, signal);
        if (!envelope.data || typeof envelope.data !== 'object') {
            throw new WeknoraApiError(`GET /chunks/by-id/${chunkId} returned no chunk payload`);
        }
        return envelope.data;
    }
    /** `PUT /chunks/:knowledge_id/:id` */
    async updateChunk(knowledgeId, chunkId, opts, signal) {
        const payload = {
            expected_revision: opts.expectedRevision,
        };
        if (opts.content !== undefined)
            payload['content'] = opts.content;
        if (opts.isEnabled !== undefined)
            payload['is_enabled'] = opts.isEnabled;
        const { envelope } = await this.request('PUT', `/chunks/${encodeURIComponent(knowledgeId)}/${encodeURIComponent(chunkId)}`, { json: payload }, signal);
        if (!envelope.data) {
            throw new WeknoraApiError(`PUT /chunks/${knowledgeId}/${chunkId} returned no chunk payload`);
        }
        return {
            chunk: envelope.data,
            summaryStatus: envelope.summary_status,
            description: envelope.description,
        };
    }
    /** `DELETE /chunks/:knowledge_id/:id` */
    async deleteChunk(knowledgeId, chunkId, signal) {
        await this.request('DELETE', `/chunks/${encodeURIComponent(knowledgeId)}/${encodeURIComponent(chunkId)}`, {}, signal);
    }
    /** `GET /knowledge-bases` */
    async listKnowledgeBases(signal) {
        const { envelope } = await this.request('GET', '/knowledge-bases', {}, signal);
        return Array.isArray(envelope.data) ? envelope.data : [];
    }
    /** `POST /knowledge-search` */
    async search(opts, signal) {
        return (await this.searchWithMeta(opts, signal)).results;
    }
    async searchWithMeta(opts, signal) {
        const payload = { query: opts.query };
        if (opts.knowledgeBaseIds && opts.knowledgeBaseIds.length > 0) {
            payload['knowledge_base_ids'] = opts.knowledgeBaseIds;
        }
        if (opts.knowledgeIds && opts.knowledgeIds.length > 0) {
            payload['knowledge_ids'] = opts.knowledgeIds;
        }
        const tagIds = opts.tagIds ?? [];
        if (opts.tagIds !== undefined) {
            if (tagIds.length === 0 || opts.knowledgeBaseIds?.length !== 1 || opts.knowledgeIds?.length) {
                throw new Error('Tag search requires non-empty tag_ids and exactly one knowledge base, without knowledge_ids');
            }
            payload['tag_ids'] = tagIds;
        }
        const { envelope } = await this.request('POST', '/knowledge-search', { json: payload }, signal);
        const results = Array.isArray(envelope.data) ? envelope.data : [];
        if (tagIds.length > 0) {
            // Older deployments can ignore unknown request fields. Verify the scope before exposing any hits.
            const ids = [...new Set(results.map(hit => hit.knowledge_id))];
            for (const id of ids) {
                if (!id)
                    throw new WeknoraApiError('Tag search returned a hit without a document ID');
                const doc = await this.getDocument(id, signal);
                if (doc.id !== id || doc.knowledge_base_id !== opts.knowledgeBaseIds?.[0]
                    || !doc.tags?.some(tag => tagIds.includes(tag.id))) {
                    throw new WeknoraApiError('Tag search returned a document outside the requested scope. Check server support for tag_ids.');
                }
            }
        }
        return envelope.meta?.rerank ? { results, rerank: envelope.meta.rerank } : { results };
    }
    /** `GET /knowledge-bases/:id` */
    async getKnowledgeBase(kbId, signal) {
        const { envelope } = await this.request('GET', `/knowledge-bases/${encodeURIComponent(kbId)}`, {}, signal);
        if (!envelope.data || typeof envelope.data !== 'object') {
            throw new WeknoraApiError(`GET /knowledge-bases/${kbId} returned no payload`);
        }
        return envelope.data;
    }
    /** `POST /knowledge-bases` */
    async createKnowledgeBase(opts, signal) {
        const payload = { name: opts.name };
        if (opts.description !== undefined)
            payload['description'] = opts.description;
        if (opts.type !== undefined)
            payload['type'] = opts.type;
        if (opts.embeddingModelId !== undefined)
            payload['embedding_model_id'] = opts.embeddingModelId;
        if (opts.summaryModelId !== undefined)
            payload['summary_model_id'] = opts.summaryModelId;
        if (opts.chunkingConfig !== undefined)
            payload['chunking_config'] = opts.chunkingConfig;
        const { envelope } = await this.request('POST', '/knowledge-bases', { json: payload }, signal);
        if (!envelope.data || typeof envelope.data !== 'object') {
            throw new WeknoraApiError('POST /knowledge-bases returned no payload');
        }
        return envelope.data;
    }
    /** Update only explicitly supplied fields through the partial-update API. */
    async updateKnowledgeBase(kbId, opts, signal) {
        const pathName = `/knowledge-bases/${encodeURIComponent(kbId)}`;
        try {
            return await this.requestData('PATCH', pathName, { json: {
                    name: opts.name,
                    description: opts.description,
                    embedding_model_id: opts.embeddingModelId,
                    summary_model_id: opts.summaryModelId,
                    chunking_config: opts.chunkingConfig,
                } }, signal);
        }
        catch (error) {
            if (error instanceof WeknoraApiError && (error.status === 404 || error.status === 405)) {
                throw new WeknoraApiError(`Knowledge base PATCH is unavailable for this target or deployment: ${error.message}`, error.status, error.code);
            }
            throw error;
        }
    }
    /** @deprecated Use {@link updateKnowledgeBase}; kept for callers written against the old name. */
    async patchKnowledgeBase(kbId, opts, signal) {
        return this.updateKnowledgeBase(kbId, opts, signal);
    }
    async requestData(method, pathName, options, signal) {
        const { envelope } = await this.request(method, pathName, options, signal);
        if (envelope.data === undefined || envelope.data === null) {
            throw new WeknoraApiError(`${method} ${pathName} returned no payload`);
        }
        return envelope.data;
    }
    getDocumentStages(id, attempt, signal) {
        return this.requestData('GET', `/knowledge/${encodeURIComponent(id)}/stages`, { query: { attempt } }, signal);
    }
    previewChunks(sample, config, signal) {
        return this.requestData('POST', '/chunker/preview', { json: { text: sample, chunking_config: config } }, signal);
    }
    listMoveTargets(sourceId, signal) {
        return this.requestData('GET', `/knowledge-bases/${encodeURIComponent(sourceId)}/move-targets`, {}, signal);
    }
    submitMove(sourceId, targetId, ids, signal) {
        return this.requestData('POST', '/knowledge/move', { json: {
                source_kb_id: sourceId,
                target_kb_id: targetId,
                knowledge_ids: ids,
                mode: 'reuse_vectors',
            } }, signal);
    }
    getMoveProgress(taskId, signal) {
        return this.requestData('GET', `/knowledge/move/progress/${encodeURIComponent(taskId)}`, {}, signal);
    }
    async waitForTask(getProgress, signal) {
        const pollSignal = deadline(signal, this.config.pollTimeoutMs);
        let progress;
        try {
            while (!pollSignal.aborted) {
                progress = await getProgress(pollSignal);
                if (progress.status === 'completed' || progress.status === 'failed')
                    return progress;
                await sleep(this.config.pollIntervalMs, pollSignal);
            }
        }
        catch (error) {
            if (!pollSignal.aborted || signal.aborted)
                throw error;
        }
        signal.throwIfAborted();
        return progress;
    }
    listFolders(kbId, signal) {
        return this.requestData('GET', `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/folders`, {}, signal);
    }
    async moveDocumentsToFolder(kbId, ids, folder, signal) {
        await this.request('POST', '/knowledge/folder', { json: {
                kb_id: kbId,
                knowledge_ids: ids,
                folder_path: folder,
            } }, signal);
    }
    listFaqEntries(kbId, query, signal) {
        return this.requestData('GET', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entries`, { query }, signal);
    }
    getFaqEntry(kbId, entryId, signal) {
        return this.requestData('GET', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entries/${entryId}`, {}, signal);
    }
    searchFaq(kbId, query, count, signal) {
        return this.requestData('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/search`, { json: { query_text: query, match_count: count } }, signal);
    }
    createFaqEntry(kbId, entry, signal) {
        return this.requestData('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entry`, { json: entry }, signal);
    }
    updateFaqEntry(kbId, entryId, entry, signal) {
        return this.requestData('PUT', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entries/${entryId}`, { json: entry }, signal);
    }
    async deleteFaqEntry(kbId, entryId, signal) {
        await this.request('DELETE', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entries`, {
            json: { ids: [entryId] },
        }, signal);
    }
    submitFaqImport(kbId, entries, dryRun, signal) {
        return this.requestData('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entries`, { json: { mode: 'append', dry_run: dryRun, entries } }, signal);
    }
    getFaqImportProgress(taskId, signal) {
        return this.requestData('GET', `/faq/import/progress/${encodeURIComponent(taskId)}`, {}, signal);
    }
    openDocument(id, signal) {
        return this.openFile('GET', `/knowledge/${encodeURIComponent(id)}/download`, signal);
    }
    openDocumentsArchive(kbId, ids, signal) {
        return this.openFile('POST', `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/batch-download`, signal, {
            json: { ids },
        });
    }
    openFaqExport(kbId, format, signal) {
        return this.openFile('GET', `/knowledge-bases/${encodeURIComponent(kbId)}/faq/entries/export`, signal, {
            query: { format },
        });
    }
    async openFile(method, pathName, signal, options = {}) {
        const response = await this.fetchImpl(this.url(pathName, options.query), {
            method,
            headers: this.authHeaders({ Accept: '*/*', 'Content-Type': 'application/json' }),
            ...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
            redirect: 'error',
            signal: deadline(signal, this.config.uploadTimeoutMs),
        });
        if (!response.ok) {
            const body = await response.text();
            throw new WeknoraApiError(`${method} ${pathName} returned HTTP ${response.status}: ${reasonOf(body, parseEnvelope(body))}`, response.status);
        }
        return response;
    }
    /** `DELETE /knowledge-bases/:id` */
    async deleteKnowledgeBase(kbId, signal) {
        await this.request('DELETE', `/knowledge-bases/${encodeURIComponent(kbId)}`, {}, signal);
    }
}
//# sourceMappingURL=client.js.map