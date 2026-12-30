const EXPECT_HINTS = ['期望', '应该', '不要', '而非', '改为', '而不是', '不该'];
const NEED_INFO_ASK = '① 页面与入口 ② 期望效果 ③ 当前现象 ④ 影响版本或可复现的包';
const CUSTOM_FIELD_HINTS = {
    steps: ['复现', '步骤', '操作路径'],
    expected: ['预期', '期望'],
    actual: ['实际', '现状', '现象'],
    version: ['版本', '影响版本'],
    module: ['模块', '页面', '功能'],
};
function asObject(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    return value;
}
function asArray(value) {
    return Array.isArray(value) ? value : [];
}
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function textOf(value) {
    if (value === null || value === undefined)
        return '';
    if (typeof value === 'string') {
        const text = value.trim();
        if (text.startsWith('{') && (text.includes('htmlValue') || text.includes('jsonMLValue'))) {
            try {
                return textOf(JSON.parse(text));
            }
            catch {
                return text;
            }
        }
        return text;
    }
    if (typeof value === 'number' || typeof value === 'boolean')
        return String(value);
    if (Array.isArray(value)) {
        return value
            .map((item) => textOf(item))
            .filter((item) => item !== '')
            .join('\n')
            .trim();
    }
    const node = asObject(value);
    if (!node)
        return '';
    if ('jsonMLValue' in node)
        return jsonmlText(node.jsonMLValue).trim();
    if ('htmlValue' in node)
        return htmlText(typeof node.htmlValue === 'string' ? node.htmlValue : String(node.htmlValue ?? ''));
    for (const key of ['displayValue', 'displayName', 'text', 'value', 'name']) {
        if (key in node)
            return textOf(node[key]);
    }
    return '';
}
function jsonmlText(node) {
    if (typeof node === 'string')
        return node;
    if (!Array.isArray(node) || node.length === 0)
        return '';
    const tag = typeof node[0] === 'string' ? node[0] : '';
    if (tag === 'img')
        return '[图片]';
    if (tag === 'br')
        return '\n';
    return node
        .slice(1)
        .filter((child) => !isPlainObject(child))
        .map((child) => jsonmlText(child))
        .join('');
}
function htmlText(html) {
    let text = html || '';
    text = text.replace(/<img[^>]*>/gi, '[图片]');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/p>/gi, '\n');
    text = text.replace(/<[^>]+>/g, '');
    text = text
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"');
    return text.replace(/\n{3,}/g, '\n\n').trim();
}
const TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
});
export function formatTime(value) {
    const ms = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(ms) || ms <= 0)
        return '';
    return TIME_FORMAT.format(new Date(ms)).replace(/\//g, '-');
}
function personName(value) {
    const node = asObject(value);
    return node ? textOf(node.name) || textOf(node.displayName) : textOf(value);
}
function identifierOf(value) {
    const node = asObject(value);
    return node ? textOf(node.id) : '';
}
function fieldValue(field) {
    const values = asArray(field.values);
    if (values.length > 0) {
        return values
            .map((item) => textOf(item))
            .filter((item) => item !== '')
            .join('、');
    }
    return textOf(field.value) || textOf(field.fieldValue);
}
function parseCustomFields(raw) {
    const out = { steps: '', expected: '', actual: '', version: '', module: '', priority: '', severity: '' };
    for (const item of asArray(raw)) {
        const field = asObject(item);
        if (!field)
            continue;
        const name = textOf(field.fieldName) || textOf(field.fieldIdentifier) || textOf(asObject(field.field)?.name);
        const key = textOf(field.fieldId) || textOf(field.fieldIdentifier);
        const value = fieldValue(field);
        if (!value)
            continue;
        if (key === 'priority' && !out.priority)
            out.priority = value;
        if (key === 'seriousLevel' && !out.severity)
            out.severity = value;
        for (const [kind, hints] of Object.entries(CUSTOM_FIELD_HINTS)) {
            if (!name)
                continue;
            if (!hints.some((hint) => name.includes(hint)))
                continue;
            const slot = kind;
            if (!out[slot])
                out[slot] = value;
        }
    }
    return out;
}
export function evaluateInfo(bug) {
    const title = (bug.title || '').trim();
    const signals = [];
    if (bug.steps)
        signals.push('复现步骤');
    if (bug.expected)
        signals.push('预期结果');
    if (bug.actual)
        signals.push('实际结果');
    if (bug.module)
        signals.push(`模块 ${bug.module}`);
    if ((bug.description || '').trim().length >= 20)
        signals.push(`描述 ${bug.description.trim().length} 字`);
    const titleHasExpectation = title.length >= 12 && EXPECT_HINTS.some((hint) => title.includes(hint));
    if (titleHasExpectation)
        signals.push('标题写了期望效果');
    bug.enough = Boolean(title) && signals.length > 0;
    bug.thinInfo =
        bug.enough &&
            !bug.steps &&
            !bug.expected &&
            !bug.actual &&
            !bug.module &&
            (bug.description || '').trim().length < 20;
    bug.infoSignals = signals;
    bug.missingForFix = [];
    if (!bug.enough) {
        if (!title)
            bug.missingForFix.push('标题为空（工单可能没取到）');
        if (bug.descriptionOnlyImages)
            bug.missingForFix.push('描述只有截图，没有文字');
        else if (!bug.description)
            bug.missingForFix.push('没有描述');
        bug.missingForFix.push(`还需要：${NEED_INFO_ASK}`);
    }
}
export function parseWorkitem(payload, fallbackIdentifier = '') {
    const node = asObject(payload) ?? {};
    const id = textOf(node.id) || textOf(node.workitemId);
    const serial = (textOf(node.serialNumber) || fallbackIdentifier).toUpperCase();
    const description = textOf(node.description);
    const formatType = textOf(node.formatType);
    const custom = parseCustomFields(node.customFieldValues);
    const statusNode = asObject(node.status) ?? {};
    const sprintNode = asObject(node.sprint) ?? {};
    const versions = asArray(node.versions)
        .map((item) => textOf(item))
        .filter((item) => item !== '');
    const participants = asArray(node.participants)
        .map((item) => personName(item))
        .filter((item) => item !== '');
    const imagesOnly = (description === '' || description.replace(/\[图片\]/g, '').trim() === '') &&
        (description.includes('[图片]') || formatType === 'RICHTEXT');
    const bug = {
        identifier: serial,
        id,
        title: textOf(node.subject) || textOf(node.title),
        status: textOf(statusNode.displayName) || textOf(statusNode.name) || textOf(node.status),
        statusId: textOf(statusNode.id),
        sprint: textOf(sprintNode.name),
        versions,
        assignedTo: personName(node.assignedTo),
        creator: personName(node.creator),
        participants,
        priority: custom.priority,
        severity: custom.severity,
        description,
        descriptionOnlyImages: imagesOnly,
        steps: custom.steps,
        expected: custom.expected,
        actual: custom.actual,
        version: custom.version,
        module: custom.module,
        createdAt: Number(node.gmtCreate) || 0,
        updatedAt: Number(node.gmtModified) || 0,
        url: textOf(node.detailUrl) || textOf(node.url) || (id ? `https://devops.aliyun.com/projex/bug/${id}` : ''),
        category: textOf(node.categoryId) || textOf(asObject(node.workitemType)?.name),
        enough: false,
        thinInfo: false,
        infoSignals: [],
        missingForFix: [],
    };
    evaluateInfo(bug);
    return bug;
}
export function parseBrief(payload) {
    const node = asObject(payload) ?? {};
    const id = textOf(node.id);
    const createdAt = Number(node.gmtCreate) || 0;
    return {
        identifier: textOf(node.serialNumber).toUpperCase(),
        id,
        title: textOf(node.subject) || textOf(node.title),
        status: textOf(asObject(node.status)?.displayName) || textOf(node.status),
        sprint: textOf(asObject(node.sprint)?.name),
        assignee: personName(node.assignedTo),
        assigneeId: identifierOf(node.assignedTo),
        createdAt,
        createdText: formatTime(createdAt),
        url: textOf(node.detailUrl) || (id ? `https://devops.aliyun.com/projex/bug/${id}` : ''),
    };
}
