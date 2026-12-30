import { BugError } from './errors.js';
import { fetchBug } from './detail.js';
import { resolveStatusIds } from './list.js';
import { parseWorkitem } from './parse.js';
function nameOfStatusId(statuses, id) {
    for (const [name, statusId] of Object.entries(statuses)) {
        if (statusId === id)
            return name;
    }
    return null;
}
export async function changeStatus(api, input) {
    if (!api.settings.writeEnabled) {
        throw new BugError('write_disabled', '写操作没有开启，改状态被拦下了', '在 <dataDir>/yunxiao.yml 里加 write.enabled: true 再试（默认关，防止误改别人的工单）');
    }
    const bug = await fetchBug(api, input.identifier);
    const requested = (input.status ?? '').trim();
    const targetName = requested || api.settings.writeDefaultStatus;
    if (!targetName) {
        throw new BugError('bad_argument', '没给目标状态，配置里也没有默认值', '传 status，或在 <dataDir>/yunxiao.yml 里写 write.defaultStatus: 处理中');
    }
    let target;
    try {
        target = await resolveStatusIds(api, targetName);
    }
    catch (error) {
        if (error instanceof BugError && error.code === 'unknown_status') {
            const prefix = requested ? '' : `（这是配置里的默认状态 write.defaultStatus）`;
            throw new BugError(error.code, `${prefix}${error.message}`, `${error.hint}。状态名→id 只认配置和实际数据里出现过的，工作流里定义了但没人用过的状态要手动补：写进 <dataDir>/yunxiao.yml 的 statuses，或直接把状态 id 传给 status`);
        }
        throw error;
    }
    if (target.ids.length === 0) {
        throw new BugError('bad_argument', '目标状态是空的', '给一个状态名（如「已修复」）或状态 id');
    }
    if (target.ids.length > 1) {
        throw new BugError('bad_argument', `改状态一次只能给一个目标，收到 ${target.ids.length} 个：${target.ids.join(', ')}`, '多个状态只适用于列表筛选；改状态请只给一个');
    }
    const toId = target.ids[0];
    const toLabel = nameOfStatusId(api.settings.statuses, toId) || target.labels[0] || toId;
    const base = {
        identifier: bug.identifier,
        id: bug.id,
        url: bug.url,
        from: bug.status,
        fromId: bug.statusId,
        to: toLabel,
        toId,
    };
    if (bug.statusId && bug.statusId === toId) {
        return {
            ...base,
            changed: false,
            confirmed: bug.status,
            confirmedId: bug.statusId,
            note: `已经是「${bug.status}」，没有提交修改`,
        };
    }
    const field = api.settings.statusField;
    let written = null;
    try {
        const response = await api.put(`/workitems/${encodeURIComponent(bug.id)}`, { [field]: toId });
        if (response.data && typeof response.data === 'object' && Object.keys(response.data).length > 0) {
            written = parseWorkitem(response.data, bug.identifier);
        }
    }
    catch (error) {
        if (error instanceof BugError) {
            const blocked = /不能流转|not allowed|invalid.*transition/i.test(error.message);
            throw new BugError(error.code, `把 ${bug.identifier} 改成「${toLabel}」失败：${error.message}`, blocked
                ? `工作流不允许「${bug.status || '当前状态'}」直接改成「${toLabel}」。去云效页面上看这条工单当前能流转到哪些状态，换一个目标，或先在页面上流转`
                : '确认 token 有编辑权限、这个状态 id 属于该项目的工作流；401/403 先换 token');
        }
        throw error;
    }
    let fresh = null;
    try {
        fresh = await fetchBug(api, bug.id);
    }
    catch {
        fresh = null;
    }
    const confirmedBug = fresh ?? written;
    const confirmed = confirmedBug?.status ?? '';
    const confirmedId = confirmedBug?.statusId ?? '';
    const notes = [];
    if (!fresh)
        notes.push('写成功但回读失败，状态以云效页面为准');
    else if (confirmedId && confirmedId !== toId) {
        notes.push(`服务端现在的状态是「${confirmed}」，和请求的「${toLabel}」不一致——可能被工作流规则拦下了`);
    }
    return {
        ...base,
        changed: true,
        confirmed,
        confirmedId,
        note: notes.join('；'),
    };
}
