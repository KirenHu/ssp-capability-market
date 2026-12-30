import { requireProject } from './config.js';
import { BugError } from './errors.js';
import { parseWorkitem, textOf } from './parse.js';
const LINK_ID_RE = /devops\.aliyun\.com\/projex\/(?:[^\s]*?\/)?bug\/([0-9a-f]{16,40})/i;
const SERIAL_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const HEX_ID_RE = /^[0-9a-f]{16,40}$/i;
export function parseIdentifier(input) {
    const raw = (input ?? '').trim();
    if (!raw) {
        throw new BugError('bad_argument', '云效工单编号为空', '形如 PROJ-123；直接贴工单链接也可以');
    }
    const link = raw.match(LINK_ID_RE);
    if (link && link[1])
        return { kind: 'id', value: link[1].toLowerCase(), raw };
    if (SERIAL_RE.test(raw))
        return { kind: 'serial', value: raw.toUpperCase(), raw };
    if (HEX_ID_RE.test(raw))
        return { kind: 'id', value: raw.toLowerCase(), raw };
    throw new BugError('bad_argument', `这不是云效工单编号，也不是工单链接：${raw}`, '形如 PROJ-123（前缀-数字），或 https://devops.aliyun.com/projex/.../bug/<id>');
}
async function fetchById(api, id, fallbackSerial) {
    const { data } = await api.get(`/workitems/${encodeURIComponent(id)}`);
    const bug = parseWorkitem(data, fallbackSerial);
    if (!bug.title) {
        throw new BugError('not_found', `云效返回的 ${fallbackSerial || id} 没有标题，等于没取到工单`, '确认编号存在、token 有该项目权限；再检查 <dataDir>/yunxiao.yml 的 organizationId / projectId');
    }
    return bug;
}
async function tryFetchById(api, id) {
    try {
        const { data } = await api.get(`/workitems/${encodeURIComponent(id)}`);
        const bug = parseWorkitem(data, '');
        return bug.title ? bug : null;
    }
    catch (error) {
        if (error instanceof BugError && error.code === 'missing_credential')
            throw error;
        return null;
    }
}
async function searchIdBySerial(api, serial) {
    const config = api.settings;
    const projectId = requireProject(config);
    const body = {
        category: config.category,
        orderBy: 'gmtCreate',
        page: 1,
        perPage: 50,
        sort: 'desc',
        spaceId: projectId,
        spaceType: config.spaceType,
        conditions: JSON.stringify({
            conditionGroups: [
                [
                    {
                        fieldIdentifier: 'serialNumber',
                        operator: 'CONTAINS',
                        value: serial,
                        toValue: null,
                        className: 'string',
                        format: 'input',
                    },
                ],
            ],
        }),
    };
    const { data } = await api.post('/workitems:search', body);
    const items = Array.isArray(data) ? data : [];
    const serials = [];
    for (const item of items) {
        const node = (item ?? {});
        const candidate = textOf(node.serialNumber).toUpperCase();
        if (candidate)
            serials.push(candidate);
        if (candidate === serial) {
            const id = textOf(node.id);
            if (id)
                return id;
        }
    }
    const nearby = serials.slice(0, 5).join('、');
    throw new BugError('not_found', `云效项目 ${projectId} 里找不到 ${serial}${nearby ? `（相近的有 ${nearby}）` : ''}`, '确认编号拼写；编号属于别的项目时改 projectId，链接里的组织/项目也要对得上');
}
export async function fetchBug(api, input) {
    const spec = parseIdentifier(input);
    if (spec.kind === 'id')
        return fetchById(api, spec.value, '');
    const direct = await tryFetchById(api, spec.value);
    if (direct) {
        if (!direct.identifier)
            direct.identifier = spec.value;
        return direct;
    }
    const id = await searchIdBySerial(api, spec.value);
    return fetchById(api, id, spec.value);
}
