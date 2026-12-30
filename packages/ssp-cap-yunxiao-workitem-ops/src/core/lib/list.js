import { requireProject } from './config.js';
import { BugError } from './errors.js';
import { parseBrief, textOf } from './parse.js';
const CACHE_TTL_MS = 10 * 60 * 1000;
const sprintCache = new Map();
const memberCache = new Map();
const statusCache = new Map();
function cacheKey(config, projectId) {
    return `${(config.organizationId || '').trim()}:${projectId}`;
}
export function clearListCaches() {
    sprintCache.clear();
    memberCache.clear();
    statusCache.clear();
}
function fresh(slot) {
    return Boolean(slot) && Date.now() - slot.at < CACHE_TTL_MS;
}
function numberHeader(headers, name) {
    const raw = headers.get(name);
    if (!raw)
        return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}
function asObject(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    return value;
}
function asArray(value) {
    return Array.isArray(value) ? value : [];
}
async function fetchPage(api, conditions, page, perPage) {
    const config = api.settings;
    const projectId = requireProject(config);
    const body = {
        category: config.category,
        orderBy: 'gmtCreate',
        page,
        perPage,
        sort: 'desc',
        spaceId: projectId,
        spaceType: config.spaceType,
    };
    if (conditions.length > 0)
        body.conditions = JSON.stringify({ conditionGroups: [conditions] });
    const { data, headers } = await api.post('/workitems:search', body);
    const items = Array.isArray(data) ? data : asArray(asObject(data)?.items);
    return {
        items,
        total: numberHeader(headers, 'x-total'),
        totalPages: numberHeader(headers, 'x-total-pages'),
    };
}
async function statusNameMap(api) {
    const projectId = api.settings.projectId;
    const key = cacheKey(api.settings, projectId);
    const cached = statusCache.get(key);
    if (cached && fresh(cached))
        return cached.value;
    const result = await fetchPage(api, [], 1, 100);
    const map = {};
    for (const item of result.items) {
        const node = asObject(item) ?? {};
        const status = asObject(node.status) ?? {};
        const name = textOf(status.displayName) || textOf(status.name);
        const id = textOf(status.id);
        if (name && id && !map[name])
            map[name] = id;
    }
    statusCache.set(key, { at: Date.now(), value: map });
    return map;
}
export async function resolveStatusIds(api, input) {
    const config = api.settings;
    const tokens = input
        .split(/[,，、/\s]+/)
        .map((token) => token.trim())
        .filter(Boolean);
    const ids = [];
    const labels = [];
    const unknown = [];
    let learned = null;
    for (const token of tokens) {
        if (/^\d+$/.test(token)) {
            ids.push(token);
            labels.push(token);
            continue;
        }
        const configured = config.statuses[token];
        if (configured) {
            ids.push(configured);
            labels.push(token);
            continue;
        }
        if (!learned)
            learned = await statusNameMap(api);
        const discovered = learned[token];
        if (discovered) {
            ids.push(discovered);
            labels.push(token);
            continue;
        }
        unknown.push(token);
    }
    if (unknown.length > 0) {
        const known = Object.keys(await statusNameMap(api));
        throw new BugError('unknown_status', `不认识的状态：${unknown.join('、')}`, `已知状态：${known.join(' / ')}；要加新名字就写进 <dataDir>/yunxiao.yml 的 statuses`);
    }
    return { ids, labels };
}
async function loadSprints(api) {
    const projectId = requireProject(api.settings);
    const key = cacheKey(api.settings, projectId);
    const cached = sprintCache.get(key);
    if (cached && fresh(cached))
        return cached.value;
    const { data } = await api.get(`/projects/${encodeURIComponent(projectId)}/sprints`);
    const sprints = [];
    for (const item of asArray(data)) {
        const node = asObject(item) ?? {};
        const id = textOf(node.id);
        const name = textOf(node.name);
        if (id && name)
            sprints.push({ id, name });
    }
    sprintCache.set(key, { at: Date.now(), value: sprints });
    return sprints;
}
export async function resolveSprint(api, input) {
    const raw = input.trim();
    if (/^[0-9a-f]{16,40}$/i.test(raw))
        return { id: raw.toLowerCase(), name: raw };
    const sprints = await loadSprints(api);
    const lowered = raw.toLowerCase();
    const hit = sprints.find((sprint) => sprint.name.toLowerCase() === lowered) ??
        sprints.find((sprint) => sprint.name.toLowerCase().includes(lowered));
    if (!hit) {
        throw new BugError('unknown_sprint', `找不到迭代（版本）：${raw}`, `已知迭代：${sprints.map((sprint) => sprint.name).join(' / ')}`);
    }
    return hit;
}
async function loadMembers(api) {
    const projectId = requireProject(api.settings);
    const key = cacheKey(api.settings, projectId);
    const cached = memberCache.get(key);
    if (cached && fresh(cached))
        return cached.value;
    const { data } = await api.get(`/projects/${encodeURIComponent(projectId)}/members`);
    const members = [];
    for (const item of asArray(data)) {
        const node = asObject(item) ?? {};
        const id = textOf(node.userId) || textOf(node.id);
        const name = textOf(node.userName) || textOf(node.name);
        if (id && name)
            members.push({ id, name });
    }
    memberCache.set(key, { at: Date.now(), value: members });
    return members;
}
export async function resolveMember(api, input) {
    const raw = input.trim();
    const members = await loadMembers(api);
    const lowered = raw.toLowerCase();
    const hit = members.find((member) => member.name.toLowerCase() === lowered) ??
        members.find((member) => member.name.toLowerCase().includes(lowered));
    if (!hit) {
        throw new BugError('unknown_member', `项目成员里没有：${raw}`, `可用成员：${members.map((member) => member.name).slice(0, 15).join(' / ')}（多到放不下就先在云效里确认姓名）`);
    }
    return hit;
}
function clampInt(value, min, max, fallback) {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(number))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(number)));
}
export async function listBugs(api, query) {
    const config = api.settings;
    const limit = clampInt(query.limit, 1, 100, config.defaultLimit);
    const page = clampInt(query.page, 1, 1000, 1);
    const conditions = [];
    const serverFilters = [];
    const clientFilters = [];
    const notes = [];
    const statusInput = (query.status ?? config.defaultStatus ?? '').trim();
    if (statusInput && statusInput !== '*' && statusInput !== '全部') {
        const { ids, labels } = await resolveStatusIds(api, statusInput);
        conditions.push({
            fieldIdentifier: config.statusField,
            operator: 'CONTAINS',
            value: ids,
            toValue: null,
            className: 'status',
            format: 'list',
        });
        serverFilters.push(`状态 ${labels.join('、')}`);
    }
    else {
        notes.push('未按状态筛选，这次看的是全部状态');
    }
    const keyword = (query.keyword ?? '').trim();
    if (keyword) {
        conditions.push({
            fieldIdentifier: 'subject',
            operator: 'CONTAINS',
            value: keyword,
            toValue: null,
            className: 'string',
            format: 'input',
        });
        serverFilters.push(`标题含「${keyword}」`);
    }
    const sprintInput = (query.sprint ?? '').trim();
    if (sprintInput) {
        const sprint = await resolveSprint(api, sprintInput);
        conditions.push({
            fieldIdentifier: 'sprint',
            operator: 'CONTAINS',
            value: [sprint.id],
            toValue: null,
            className: 'sprint',
            format: 'list',
        });
        serverFilters.push(`迭代 ${sprint.name}`);
    }
    const assigneeInput = (query.assignee ?? '').trim();
    let assigneeId = '';
    if (assigneeInput) {
        const member = await resolveMember(api, assigneeInput);
        assigneeId = member.id;
        clientFilters.push(`处理人 ${member.name}`);
    }
    const sinceDays = Number(query.sinceDays);
    const sinceMs = Number.isFinite(sinceDays) && sinceDays > 0 ? Date.now() - Math.trunc(sinceDays) * 86_400_000 : 0;
    if (sinceMs)
        clientFilters.push(`最近 ${Math.trunc(sinceDays)} 天创建`);
    if (!assigneeId && !sinceMs) {
        const result = await fetchPage(api, conditions, page, limit);
        if (conditions.length === 0)
            notes.push('没有服务端筛选条件');
        return {
            items: result.items.map(parseBrief),
            total: result.total,
            matched: result.items.length,
            scanned: result.items.length,
            truncated: false,
            serverFilters,
            clientFilters,
            notes,
        };
    }
    const perPage = 100;
    const maxPages = Math.max(1, Math.ceil(config.maxScan / perPage));
    const matchedItems = [];
    let scanned = 0;
    let total = null;
    let truncated = false;
    for (let index = 1; index <= maxPages; index += 1) {
        const result = await fetchPage(api, conditions, index, perPage);
        if (total === null)
            total = result.total;
        scanned += result.items.length;
        let oldest = Number.POSITIVE_INFINITY;
        for (const item of result.items) {
            const brief = parseBrief(item);
            if (brief.createdAt > 0 && brief.createdAt < oldest)
                oldest = brief.createdAt;
            if (assigneeId && brief.assigneeId !== assigneeId)
                continue;
            if (sinceMs && brief.createdAt < sinceMs)
                continue;
            matchedItems.push(brief);
        }
        if (result.items.length < perPage)
            break;
        if (sinceMs && oldest < sinceMs)
            break;
        if (index === maxPages)
            truncated = true;
    }
    if (truncated)
        notes.push(`只扫描了最新的 ${scanned} 条（上限 maxScan=${config.maxScan}），更早的没看`);
    const start = (page - 1) * limit;
    return {
        items: matchedItems.slice(start, start + limit),
        total,
        matched: matchedItems.length,
        scanned,
        truncated,
        serverFilters,
        clientFilters,
        notes,
    };
}
