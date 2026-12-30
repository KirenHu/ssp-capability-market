import { formatTime } from './parse.js';
function clip(text, limit = 600) {
    const value = (text ?? '').trim();
    return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}
function cell(text, limit = 48) {
    const value = (text ?? '').replace(/\|/g, '／').replace(/\s+/g, ' ').trim();
    return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}
export function renderBug(bug) {
    const lines = [];
    lines.push([bug.identifier || '(无编号)', bug.title || '(无标题)'].join('  '));
    const meta = [];
    if (bug.status)
        meta.push(`状态 ${bug.status}`);
    if (bug.sprint)
        meta.push(`迭代 ${bug.sprint}`);
    if (bug.versions.length > 0)
        meta.push(`影响版本 ${bug.versions.join('、')}`);
    if (bug.priority)
        meta.push(`优先级 ${bug.priority}`);
    if (bug.severity)
        meta.push(`严重程度 ${bug.severity}`);
    if (bug.assignedTo)
        meta.push(`处理人 ${bug.assignedTo}`);
    if (bug.creator)
        meta.push(`创建人 ${bug.creator}`);
    if (bug.createdAt)
        meta.push(`创建 ${formatTime(bug.createdAt)}`);
    if (meta.length > 0)
        lines.push(meta.join(' · '));
    if (bug.url)
        lines.push(`链接 ${bug.url}`);
    if (bug.descriptionOnlyImages)
        lines.push('描述 （只有截图，没有文字）');
    else if (bug.description)
        lines.push(`描述 ${clip(bug.description, 800)}`);
    if (bug.steps)
        lines.push(`复现步骤 ${clip(bug.steps)}`);
    if (bug.expected)
        lines.push(`预期 ${clip(bug.expected)}`);
    if (bug.actual)
        lines.push(`实际 ${clip(bug.actual)}`);
    if (bug.module)
        lines.push(`模块 ${bug.module}`);
    if (!bug.enough) {
        lines.push(`信息 不足：${bug.missingForFix.join('；')}`);
    }
    else if (bug.thinInfo) {
        lines.push(`信息 勉强够（${bug.infoSignals.join('、')}），正文只有截图、没有可复现的文字`);
    }
    else {
        lines.push(`信息 够定位（${bug.infoSignals.join('、')}）`);
    }
    return lines.join('\n');
}
export function renderList(result) {
    const lines = [];
    const filters = [...result.serverFilters, ...result.clientFilters];
    const head = filters.length > 0 ? filters.join(' · ') : '未筛选';
    const totalText = result.total === null ? '服务端未报总数' : `范围内共 ${result.total} 条`;
    const matchedText = result.clientFilters.length > 0 ? `，扫描 ${result.scanned} 条后本地匹配 ${result.matched} 条` : '';
    lines.push(`${head} → 返回 ${result.items.length} 条（${totalText}${matchedText}）`);
    if (result.items.length === 0) {
        lines.push('（没有匹配的缺陷）');
    }
    else {
        lines.push('');
        lines.push('| 编号 | 标题 | 状态 | 迭代 | 处理人 | 创建 |');
        lines.push('| --- | --- | --- | --- | --- | --- |');
        for (const item of result.items) {
            lines.push(`| ${cell(item.identifier, 16)} | ${cell(item.title)} | ${cell(item.status, 10)} | ${cell(item.sprint, 10)} | ${cell(item.assignee, 10)} | ${cell(item.createdText, 18)} |`);
        }
    }
    if (result.clientFilters.length > 0) {
        lines.push('', `本地过滤：${result.clientFilters.join('、')}（扫描 ${result.scanned} 条）`);
    }
    for (const note of result.notes)
        lines.push(`注：${note}`);
    return lines.join('\n');
}
export function renderStatusChange(change) {
    const head = `${change.identifier || '(无编号)'}  ${change.from || '(未知)'} → ${change.to}`;
    const lines = [head];
    if (change.changed) {
        lines.push(change.confirmed ? `服务端确认 状态 ${change.confirmed}` : '服务端确认 未回读到状态');
    }
    else {
        lines.push('未提交修改');
    }
    if (change.note)
        lines.push(`注：${change.note}`);
    if (change.url)
        lines.push(`链接 ${change.url}`);
    return lines.join('\n');
}
