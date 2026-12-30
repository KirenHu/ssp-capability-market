/**
 * Application-materials pack scan: proposal, budget, ethics, commitment, CV,
 * cooperation agreements and attachments.
 *
 * The scan is read-only. It classifies by file name, can recurse with explicit
 * depth/entry limits, and optionally hashes files for a REP artifact. It never
 * renames, moves or converts a file.
 *
 * @module cn-grant-proposal-precheck/pack
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { GrantError } from "./errors.js";
const KIND_PATTERNS = [
    { kind: 'ethics', pattern: /伦理|irb|ethic/u },
    { kind: 'budget', pattern: /预算|budget/u },
    { kind: 'commitment', pattern: /承诺|声明|declaration/u },
    { kind: 'cv', pattern: /简历|个人简介|curriculum|\bcv\b/u },
    { kind: 'recommendation', pattern: /推荐信|recommendation/u },
    { kind: 'cooperation', pattern: /合作协议|合作单位|合作研究|cooperation|agreement/u },
    { kind: 'attachment', pattern: /附件|附录|代表性成果|成果清单|appendix|supplement/u },
    { kind: 'application', pattern: /申请书|申请正文|proposal|application|正文/u },
];
/** Kinds matched by one relative path. */
function kindsOf(relative) {
    const base = path.basename(relative).toLowerCase();
    return KIND_PATTERNS.filter(entry => entry.pattern.test(base)).map(entry => entry.kind);
}
/** Stream-hash one regular file. */
function hashFile(file) {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256');
        const stream = createReadStream(file);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}
/** Map one directory-entry failure to a stable GrantError. */
function asGrantError(error, label) {
    if (error instanceof GrantError)
        return error;
    const code = error.code;
    if (code === 'ENOENT')
        return new GrantError('NOT_FOUND', `${label}不存在`, { cause: error });
    if (code === 'EACCES' || code === 'EPERM')
        return new GrantError('PERMISSION_DENIED', `无法读取${label}`, { cause: error });
    return new GrantError('IO_ERROR', `无法扫描${label}：${error.message}`, { cause: error });
}
/**
 * Scan a materials directory.
 * @param root - absolute directory.
 * @param options - depth/entry/hash limits.
 * @returns the materials report.
 * @throws {GrantError} when a directory or file cannot be read.
 */
export async function scanMaterials(root, options = {}) {
    const maxEntries = options.maxEntries ?? 2_000;
    const maxDepth = options.maxDepth ?? 2;
    const entries = [];
    let truncated = false;
    let depthLimited = false;
    async function walk(directory, depth) {
        let listing;
        try {
            listing = await readdir(directory, { withFileTypes: true });
        }
        catch (error) {
            throw asGrantError(error, `目录 ${directory}`);
        }
        listing.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of listing) {
            options.signal?.throwIfAborted();
            if (entries.length >= maxEntries) {
                truncated = true;
                break;
            }
            if (entry.name.startsWith('.'))
                continue;
            const absolute = path.join(directory, entry.name);
            const relative = path.relative(root, absolute).split(path.sep).join('/');
            if (entry.isSymbolicLink())
                continue;
            if (entry.isDirectory()) {
                if (depth < maxDepth)
                    await walk(absolute, depth + 1);
                else
                    depthLimited = true;
                continue;
            }
            if (!entry.isFile())
                continue;
            let info;
            try {
                info = await lstat(absolute);
            }
            catch (error) {
                throw asGrantError(error, `文件 ${relative}`);
            }
            const kinds = kindsOf(relative);
            let sha256;
            if (options.hashFiles === true) {
                try {
                    sha256 = await hashFile(absolute);
                }
                catch (error) {
                    throw asGrantError(error, `文件 ${relative}`);
                }
            }
            entries.push({
                path: relative,
                kind: kinds[0] ?? 'other',
                kinds: kinds.length === 0 ? ['other'] : kinds,
                bytes: info.size,
                ...(sha256 === undefined ? {} : { sha256 }),
            });
        }
    }
    await walk(root, 0);
    entries.sort((left, right) => left.path.localeCompare(right.path));
    const issues = [];
    const has = (kind) => entries.some(entry => entry.kinds.includes(kind));
    const expected = [
        { kind: 'application', issue: { code: 'no_application', severity: 'error', detail: '未找到申请书正文文件', suggestion: '把申请书正文放在材料包根目录（文件名含“申请书”或“正文”）' } },
        { kind: 'budget', issue: { code: 'no_budget', severity: 'warning', detail: '未找到预算表', suggestion: '补预算表，并与 grant_budget 的校验结果核对' } },
        { kind: 'ethics', issue: { code: 'no_ethics', severity: 'warning', detail: '未找到伦理批件（涉及人/动物研究时必需）', suggestion: '有伦理批件则放入材料包；不涉及的请在正文说明' } },
        { kind: 'commitment', issue: { code: 'no_commitment', severity: 'warning', detail: '未找到承诺书/声明', suggestion: '按依托单位要求补签字盖章的承诺书' } },
        { kind: 'cv', issue: { code: 'no_cv', severity: 'info', detail: '未找到申请人简历', suggestion: '部分项目类型需要简历，按指南确认' } },
        { kind: 'cooperation', issue: { code: 'no_cooperation', severity: 'info', detail: '未找到合作单位协议', suggestion: '如涉及合作单位，补充合作协议与分工说明；不涉及可忽略' } },
        { kind: 'attachment', issue: { code: 'no_attachments', severity: 'info', detail: '未找到代表性成果/附件', suggestion: '按指南要求附代表性成果清单' } },
    ];
    for (const { kind, issue } of expected) {
        if (has(kind))
            continue;
        const severity = options.required?.[kind] ?? issue.severity;
        issues.push({ ...issue, severity });
    }
    if (options.required?.recommendation !== undefined && !has('recommendation')) {
        issues.push({
            code: 'no_recommendation',
            severity: options.required.recommendation,
            detail: '未找到推荐信',
            suggestion: '部分项目类型需要推荐信，按指南确认',
        });
    }
    if (truncated) {
        issues.push({ code: 'materials_truncated', severity: 'info', detail: `材料扫描在 ${maxEntries} 个文件后停止`, suggestion: `提高 packMaxEntries（或工具参数 maxEntries）或缩小扫描目录；报告未覆盖全部文件` });
    }
    if (depthLimited) {
        issues.push({ code: 'materials_depth_truncated', severity: 'info', detail: `材料扫描在目录深度 ${maxDepth} 层停止`, suggestion: '提高 packMaxDepth（或工具参数 depth）以覆盖更深的子目录；更深目录未扫描' });
    }
    return { rootId: path.basename(root), entries, issues, ready: !issues.some(issue => issue.severity === 'error') };
}
//# sourceMappingURL=pack.js.map