/**
 * GitCode issue 读写:P7 批次(issue-collection #2 精简工具族)。
 *
 * 平台契约(2026-12-03 实测锚定,探测记录见仓 README §11):
 *   - GET/POST /repos/:owner/:repo/issues[/...]      列表默认最新在前;state=open|closed|all
 *   - POST /repos/:owner/:repo/issues                body {title, body} → {number, html_url, state}
 *   - PATCH /repos/:owner/:repo/issues/:number       **全量更新**(缺 title/body 即 400);
 *     state:"close"(单数!)落地 closed;state_event=close 200 但不落地(平台 quirk)
 *   - GET/POST /repos/:owner/:repo/issues/:number/comments  **默认最新在前**(与 PR 评论相反);
 *     元素 6 keys {body,created_at,id,target,updated_at,user},无 discussion_id/comment_type
 *   - **number 在所有 issue 响应里是字符串**("15")—— 工具层一律归一为数字
 *
 * 范围裁剪(#2 附录 + P7 拍板):不做通用 edit(全量更新 footgun,close 内部 echo-back
 * 封装)、不做 DELETE、不做 labels/milestones/assignees、issue 评论不带 images/mentions
 * 通道(未探测平台是否解析,宁缺不猜)。
 *
 * @module gitcode-mr-tools/issue
 */

import { gitcodeRequest, readWithAuthFallback } from './api.js'
import {
  GitcodeParamError, PER_PAGE_DEFAULT, PER_PAGE_MAX, intIn, requireName, requireText,
} from './conventions.js'

/** issue 列表 state 枚举(2026-12-03 实测三态均 200;默认 all,同 mr_list)。 */
export const ISSUE_STATES = ['open', 'closed', 'all']

function requireIssueNumber(number, label = 'number') {
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
    throw new GitcodeParamError(`${label} 必须是正整数,收到:${JSON.stringify(number)}`)
  }
}

/**
 * API 响应里的 number 归一:字符串("15")→ 数字 15。
 * 平台原生是字符串(实测钉死),工具面向 agent 的口径统一为数字(消费方 === 比较才成立);
 * 归一失败 = API 形状变化,PARAM 报错。
 */
function normalizeNumberResponse(v) {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isInteger(n) || n < 1) {
    throw new GitcodeParamError(`issue 响应 number 字段形状异常(非正整数字符串):${JSON.stringify(v)?.slice(0, 50)}`)
  }
  return n
}

function normalizeStateFilter(v) {
  if (v === undefined || v === null) return 'all'
  if (ISSUE_STATES.includes(v)) return v
  throw new GitcodeParamError(`state 须为 ${ISSUE_STATES.join(' | ')}(默认 all),收到:${JSON.stringify(v)}`)
}

/** list 单项投影(镜像 mr.js projectListItem:定位字段 + body_length 供上下文经济取舍)。 */
function projectIssueListItem(i) {
  if (i === null || typeof i !== 'object') return null
  return {
    number: normalizeNumberResponse(i.number),
    state: i.state,
    title: i.title,
    body_length: typeof i.body === 'string' ? i.body.length : 0,
    comments: i.comments,
    author: i.user?.login,
    created_at: i.created_at,
    updated_at: i.updated_at,
    html_url: i.html_url,
  }
}

/** 创建 issue(写)。token 在调用方把关;body 可缺省。 */
export async function createIssue(args, { apiBase, token, signal, fetchImpl }) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  requireText(args?.title, 'title')
  const body = args?.body ?? ''
  if (typeof body !== 'string') {
    throw new GitcodeParamError(`body 须为字符串(markdown 原文,工具内部负责 JSON 转义),收到:${typeof body}`)
  }
  if (token === undefined || token === null || token === '') {
    throw new GitcodeParamError('创建 issue 需要有效 token:未解析到任何 token(GITCODE_TOKEN 或 git remote 内嵌凭据)。')
  }
  const r = await gitcodeRequest({
    method: 'POST',
    path: `/repos/${args.owner}/${args.repo}/issues`,
    token,
    body: { title: args.title, body },
    signal, apiBase, fetchImpl,
  })
  const issue = r.json
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue) || issue.number === undefined) {
    throw new GitcodeParamError(`issue 创建响应缺少 number 字段(API 形状变化?):${JSON.stringify(issue)?.slice(0, 200)}`)
  }
  return {
    number: normalizeNumberResponse(issue.number),
    html_url: typeof issue.html_url === 'string' && issue.html_url !== '' ? issue.html_url : undefined,
    state: issue.state,
    raw_issue_keys: Object.keys(issue).sort(),
  }
}

/**
 * 列出 issue(读,单页;默认最新在前——平台原生排序,无需 direction)。
 * 投影字段见 projectIssueListItem;has_more 启发式语义同 mr_list(整除边界误报,见 README §8)。
 */
export async function listIssues(args, {
  apiBase, tokenState = null, signal, fetchImpl, onTokenStale,
}) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  const state = normalizeStateFilter(args?.state)
  const page = intIn(args?.page, 'page', 1, 1000, 1)
  const per_page = intIn(args?.per_page, 'per_page', 1, PER_PAGE_MAX, PER_PAGE_DEFAULT)
  const qs = `state=${encodeURIComponent(state)}&page=${page}&per_page=${per_page}`
  const r = await readWithAuthFallback({
    path: `/repos/${args.owner}/${args.repo}/issues?${qs}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  if (!Array.isArray(r.json)) {
    throw new GitcodeParamError(`issue 列表响应不是数组(API 形状变化?),拿到:${typeof r.json}`)
  }
  const items = r.json.map(projectIssueListItem).filter((x) => x !== null)
  return {
    owner: args.owner,
    repo: args.repo,
    state,
    page,
    per_page,
    count: items.length,
    has_more: items.length === per_page,
    auth: r.auth,
    items,
  }
}

/**
 * issue 详情(读)。API 响应原样返回,仅 number 归一为数字(平台原生字符串)。
 */
export async function detailIssue(args, {
  apiBase, tokenState = null, signal, fetchImpl, onTokenStale,
}) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  requireIssueNumber(args?.number)
  const r = await readWithAuthFallback({
    path: `/repos/${args.owner}/${args.repo}/issues/${args.number}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  const raw = r.json
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GitcodeParamError(`issue 详情响应不是对象(API 形状变化?),拿到:${Array.isArray(raw) ? 'array' : typeof raw}`)
  }
  return { ...raw, number: normalizeNumberResponse(raw.number), auth: r.auth }
}

/** issue 评论(写)。body 必填;不带 images/mentions 通道(平台对 issue 评论的解析未探测,宁缺不猜)。 */
export async function commentIssue(args, { apiBase, token, signal, fetchImpl }) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  requireIssueNumber(args?.number)
  requireText(args?.body, 'body')
  if (token === undefined || token === null || token === '') {
    throw new GitcodeParamError('issue 评论需要有效 token:未解析到任何 token(GITCODE_TOKEN 或 git remote 内嵌凭据)。')
  }
  const r = await gitcodeRequest({
    method: 'POST',
    path: `/repos/${args.owner}/${args.repo}/issues/${args.number}/comments`,
    token,
    body: { body: args.body },
    signal, apiBase, fetchImpl,
  })
  const c = r.json
  // 2026-12-03 实测:POST 响应含数字 id(206429888);PR 评论是 {id: hex, note_id: 数字},
  // issue 评论形状更简——防御两种口径都接,形状漂移报 PARAM
  const idOk = (v) => typeof v === 'number' || (typeof v === 'string' && v !== '')
  if (c === null || typeof c !== 'object' || (!idOk(c.note_id) && !idOk(c.id))) {
    throw new GitcodeParamError(`issue 评论响应缺少 id/note_id 字段(API 形状变化?):${JSON.stringify(c)?.slice(0, 200)}`)
  }
  return {
    id: c.note_id ?? c.id,
    body_length: args.body.length,
    issue_html_url: `https://gitcode.com/${args.owner}/${args.repo}/issues/${args.number}`,
    issue_html_url_derived: true,
    raw_comment_keys: Object.keys(c).sort(),
  }
}

/**
 * issue 评论列表(读,单页)。**默认最新在前**(平台原生,2026-12-03 实测;与 PR 评论
 * 默认升序相反)——读回刚发的评论 page=1&per_page=1 一次命中,无需 direction。
 * items 原样(元素 6 keys,见文件头;无 discussion_id 层)。
 */
export async function listIssueComments(args, {
  apiBase, tokenState = null, signal, fetchImpl, onTokenStale,
}) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  requireIssueNumber(args?.number)
  const page = intIn(args?.page, 'page', 1, 1000, 1)
  const per_page = intIn(args?.per_page, 'per_page', 1, PER_PAGE_MAX, PER_PAGE_DEFAULT)
  const qs = `page=${page}&per_page=${per_page}`
  const r = await readWithAuthFallback({
    path: `/repos/${args.owner}/${args.repo}/issues/${args.number}/comments?${qs}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  if (!Array.isArray(r.json)) {
    throw new GitcodeParamError(`issue 评论列表响应不是数组(API 形状变化?),拿到:${typeof r.json}`)
  }
  return {
    owner: args.owner,
    repo: args.repo,
    number: args.number,
    page,
    per_page,
    count: r.json.length,
    has_more: r.json.length === per_page,
    auth: r.auth,
    items: r.json,
  }
}

/**
 * 关闭 issue(写;#2 附录 state_event quirk 的工具级解法)。
 * 链路:GET 原文 → PATCH {title, body, state:"close"}(全量更新契约,内部 echo-back)
 * → PATCH 响应断言 state==="closed" → 读回 GET 二次断言(#2 记录过 200 但不落地的
 * 平台回归,写操作不静默)。GET-PATCH 之间有并发编辑窗口——issue 编辑罕见,如实登记。
 */
export async function closeIssue(args, { apiBase, token, signal, fetchImpl }) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  requireIssueNumber(args?.number)
  if (token === undefined || token === null || token === '') {
    throw new GitcodeParamError('关闭 issue 需要有效 token:未解析到任何 token(GITCODE_TOKEN 或 git remote 内嵌凭据)。')
  }

  const cur = await gitcodeRequest({
    path: `/repos/${args.owner}/${args.repo}/issues/${args.number}`,
    token, signal, apiBase, fetchImpl,
  })
  const curIssue = cur.json
  if (curIssue === null || typeof curIssue !== 'object' || typeof curIssue.title !== 'string') {
    throw new GitcodeParamError(`issue 读回形状异常(无法 echo-back title/body,API 形状变化?):${JSON.stringify(curIssue)?.slice(0, 200)}`)
  }
  const body = typeof curIssue.body === 'string' ? curIssue.body : ''

  const patched = await gitcodeRequest({
    method: 'PATCH',
    path: `/repos/${args.owner}/${args.repo}/issues/${args.number}`,
    token,
    body: { title: curIssue.title, body, state: 'close' },
    signal, apiBase, fetchImpl,
  })
  if (patched.json?.state !== 'closed') {
    throw new GitcodeParamError(`issue close 未落地:PATCH 200 但响应 state=${JSON.stringify(patched.json?.state)}`
      + '(平台 state_event quirk 的姊妹症状?#2 附录记录过 200-不落地回归,请复核 API 契约)')
  }

  const readback = await gitcodeRequest({
    path: `/repos/${args.owner}/${args.repo}/issues/${args.number}`,
    token, signal, apiBase, fetchImpl,
  })
  const rb = readback.json
  if (rb?.state !== 'closed') {
    throw new GitcodeParamError(`issue close 读回验证失败:PATCH 响应 closed 但读回 state=${JSON.stringify(rb?.state)}(并发重开或平台回归)`)
  }
  return {
    number: normalizeNumberResponse(rb.number),
    state: rb.state,
    closed: true,
    html_url: rb.html_url,
    title: rb.title,
    body_length: typeof rb.body === 'string' ? rb.body.length : 0,
    body_preserved: typeof rb.body === 'string' && rb.body.length === body.length,
    comments: rb.comments,
  }
}
