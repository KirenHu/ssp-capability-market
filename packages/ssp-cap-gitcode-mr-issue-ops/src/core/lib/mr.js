/**
 * MR 业务操作:list 投影 / detail 原样+注入防御 / create 写。
 *
 * LIST vs DETAIL 字段陷阱(需求书 §3.3,fixtures 为证):
 *   - LIST 有顶层 source_branch/target_branch,DETAIL 没有 → detail 分支名自 head.ref/base.ref 取;
 *   - DETAIL 的 mergeable_state 是对象(非字符串);
 *   - 已合并 PR 的 state 是 "merged"(不是 closed)。
 *
 * @module gitcode-mr-tools/mr
 */

import { gitcodeRequest, readWithAuthFallback } from './api.js'
import {
  PER_PAGE_DEFAULT, PER_PAGE_MAX, GitcodeParamError,
  requireName, intIn, requireText,
} from './conventions.js'

/** list 的 state 取值(API 实测:merged 是独立三态之一)。 */
export const MR_STATES = ['open', 'closed', 'merged', 'all']

/** list 参数校验与归一。 */
export function normalizeListArgs({ owner, repo, state, page, per_page }) {
  requireName(owner, 'owner')
  requireName(repo, 'repo')
  const st = state === undefined || state === null ? 'all' : state
  if (!MR_STATES.includes(st)) throw new GitcodeParamError(`state 须为 ${MR_STATES.join(' | ')},收到:${JSON.stringify(state)}`)
  return {
    owner, repo, state: st,
    page: intIn(page, 'page', 1, 1000, 1),
    per_page: intIn(per_page, 'per_page', 1, PER_PAGE_MAX, PER_PAGE_DEFAULT),
  }
}

export function normalizeDetailArgs({ owner, repo, number }) {
  requireName(owner, 'owner')
  requireName(repo, 'repo')
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
    throw new GitcodeParamError(`number 必须是正整数,收到:${JSON.stringify(number)}`)
  }
  return { owner, repo, number }
}

export function normalizeCreateArgs({ owner, repo, title, head, base, body }) {
  requireName(owner, 'owner')
  requireName(repo, 'repo')
  requireText(title, 'title')
  requireText(head, 'head')
  requireText(base, 'base')
  if (/\s/.test(head)) {
    throw new GitcodeParamError(`head 不能含空白字符(分支名或跨仓形式 owner:branch):${JSON.stringify(head)}`)
  }
  if (body !== undefined && typeof body !== 'string') {
    throw new GitcodeParamError(`body 须为字符串(markdown 原文,工具内部负责 JSON 转义),收到:${typeof body}`)
  }
  return { owner, repo, title, head, base, body: body ?? '' }
}

/** list 单项投影(需求书 T1 口径:宁缺不猜,LIST 顶层字段直取,缺失时回退 head/base.ref)。 */
function projectListItem(p) {
  if (p === null || typeof p !== 'object') return null
  const item = {
    number: p.number,
    state: p.state,
    title: p.title,
    source_branch: p.source_branch ?? p.head?.ref,
    target_branch: p.target_branch ?? p.base?.ref,
    head_sha: p.head?.sha,
    html_url: p.html_url ?? p.web_url,
    created_at: p.created_at,
    updated_at: p.updated_at,
  }
  if (p.merged_at !== undefined) item.merged_at = p.merged_at
  return item
}

/**
 * 列出 MR(单页)。响应信封:{page, per_page, state, count, has_more, items, auth, note?}。
 * @param {object} args owner/repo/state/page/per_page(已归一或原样皆可)
 * @param {{apiBase: string, tokenState?: {token: string, valid: boolean}|null,
 *          signal?: AbortSignal, fetchImpl?: typeof fetch,
 *          onTokenStale?: (t: string) => void}} opts
 */
export async function listPulls(args, { apiBase, tokenState = null, signal, fetchImpl, onTokenStale }) {
  const a = normalizeListArgs(args)
  const qs = `state=${encodeURIComponent(a.state)}&page=${a.page}&per_page=${a.per_page}`
  const r = await readWithAuthFallback({
    path: `/repos/${a.owner}/${a.repo}/pulls?${qs}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  if (!Array.isArray(r.json)) {
    throw new GitcodeParamError(`pulls 列表响应不是数组(API 形状变化?),拿到:${typeof r.json}`)
  }
  const items = r.json.map(projectListItem).filter(x => x !== null)
  return {
    owner: a.owner,
    repo: a.repo,
    state: a.state,
    page: a.page,
    per_page: a.per_page,
    count: items.length,
    // §3.4:无 X-Total 头,翻页走读——返回条数 == per_page 即可能还有下一页
    has_more: items.length === a.per_page,
    auth: r.auth,
    items,
  }
}

/**
 * MR 详情:API 响应原样全量返回(不裁剪),仅当顶层缺 source_branch/target_branch 时
 * 自 head.ref/base.ref 注入便捷字段(derived_note 标注)——DETAIL 与 LIST 字段形状
 * 不同(§3.3),注入使两种消费姿势都成立。
 */
export async function detailPull(args, { apiBase, tokenState = null, signal, fetchImpl, onTokenStale }) {
  const a = normalizeDetailArgs(args)
  const r = await readWithAuthFallback({
    path: `/repos/${a.owner}/${a.repo}/pulls/${a.number}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  const raw = r.json
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GitcodeParamError(`pulls 详情响应不是对象(API 形状变化?),拿到:${Array.isArray(raw) ? 'array' : typeof raw}`)
  }
  const out = { ...raw }
  const injected = []
  if (out.source_branch === undefined && typeof raw.head?.ref === 'string') {
    out.source_branch = raw.head.ref
    injected.push('source_branch')
  }
  if (out.target_branch === undefined && typeof raw.base?.ref === 'string') {
    out.target_branch = raw.base.ref
    injected.push('target_branch')
  }
  if (injected.length > 0) {
    out.derived_note = `注入字段 ${injected.join(' / ')} 取自 head.ref/base.ref`
      + '(DETAIL 响应原生无这两个顶层键,与 LIST 不同);其余字段为 API 原样输出,未做裁剪。'
  }
  out.auth = r.auth
  return out
}

/**
 * 创建 MR(写)。token 在调用方把关。
 * @returns {{number, html_url, state}} 成功的最小回执(需求书 T3 口径)
 */
export async function createPull(args, { apiBase, token, signal, fetchImpl }) {
  const a = normalizeCreateArgs(args)
  if (token === undefined || token === null || token === '') {
    throw new GitcodeParamError('create 需要有效 token:未解析到任何 token(GITCODE_TOKEN 或 git remote 内嵌凭据)。')
  }
  const r = await gitcodeRequest({
    method: 'POST',
    path: `/repos/${a.owner}/${a.repo}/pulls`,
    token,
    body: { title: a.title, head: a.head, base: a.base, body: a.body },
    signal, apiBase, fetchImpl,
  })
  const pr = r.json
  if (pr === null || typeof pr !== 'object' || typeof pr.number !== 'number') {
    throw new GitcodeParamError(`create 响应缺少 number 字段(API 形状变化?):${JSON.stringify(pr)?.slice(0, 200)}`)
  }
  // create 响应形状陷阱(2026-11-23 fixture 实证,58 keys,近 LIST 而非 DETAIL):
  //   - state 是 "opened"(LIST/DETAIL 用 "open")→ 归一成 open,不向外漏不一致枚举;
  //   - 无 html_url,但 web_url 与 html_url 同值(merge_requests 路径);
  //   - html_url 优先级 = 响应自带 > web_url(零额外请求)> 详情读回补 > fixture 模式推导(标 derived)。
  const normalizeState = (s) => (s === 'opened' ? 'open' : s)
  let htmlUrl = typeof pr.html_url === 'string' && pr.html_url !== '' ? pr.html_url : undefined
  let state = typeof pr.state === 'string' ? normalizeState(pr.state) : undefined
  if (htmlUrl === undefined && typeof pr.web_url === 'string' && pr.web_url !== '') htmlUrl = pr.web_url
  let htmlUrlDerived = false
  if (htmlUrl === undefined || state === undefined) {
    try {
      const d = await gitcodeRequest({
        path: `/repos/${a.owner}/${a.repo}/pulls/${pr.number}`,
        token, signal, apiBase, fetchImpl,
      })
      if (htmlUrl === undefined && typeof d.json?.html_url === 'string') htmlUrl = d.json.html_url
      if (state === undefined && typeof d.json?.state === 'string') state = d.json.state
    } catch { /* 详情读失败:不回滚 create */ }
  }
  if (htmlUrl === undefined) {
    htmlUrl = `https://gitcode.com/${a.owner}/${a.repo}/merge_requests/${pr.number}`
    htmlUrlDerived = true
  }
  return {
    number: pr.number,
    html_url: htmlUrl,
    html_url_derived: htmlUrlDerived,
    state: state ?? 'unknown',
    raw_create_keys: Object.keys(pr).sort(),
  }
}
