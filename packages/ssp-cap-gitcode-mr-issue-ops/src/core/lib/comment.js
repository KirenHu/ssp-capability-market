/**
 * PR 评论:POST(写)/ GET list(读,匿名降级)/ GET 单条(读,按 id)。
 *
 * P5 需求书 §2.2:
 *   - POST /repos/:owner/:repo/pulls/:number/comments,body JSON {"body": markdown}
 *   - 可选 path/position/position_type(行级 review)存在但先不暴露(§8-2)
 *   - 同路径 GET 已实测 200,元素含 id/target/created_at/body
 *
 * P6 增量(issue-collection #2/#3/#4/#10/#12,2026-12-03 实测定契约):
 *   - direction 排序:asc(默认)/desc,显式进 query;desc=最新在前,读回验证一次命中
 *   - summary 摘要模式:items 投影为 body_preview + 计数,全文走 getComment
 *   - mentions[] 显式 @:调用方判定,工具不自动 @(防 bot 钩子应答循环)
 *   - getComment 按 id 单条读:GET /repos/:owner/:repo/pulls/comments/:id
 *     (GitHub 风格全仓定位;注意 /pulls/:number/comments/:id 是 405)
 *
 * @module gitcode-mr-tools/comment
 */

import { gitcodeRequest, readWithAuthFallback } from './api.js'
import {
  GitcodeParamError, PER_PAGE_DEFAULT, PER_PAGE_MAX, boolIn, intIn, requireName,
} from './conventions.js'
import { uploadImages } from './upload.js'

function requireNumber(number) {
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
    throw new GitcodeParamError(`number 必须是正整数,收到:${JSON.stringify(number)}`)
  }
}

/** 评论列表排序方向(2026-12-03 实测:direction 进 query 生效;sort=created 无效,不暴露)。 */
export const DIRECTIONS = ['asc', 'desc']

/** mentions[] 上限(护栏;#3 修正口径:显式参数,调用方判定,工具不自动 @)。 */
export const MENTIONS_MAX = 20

/** 摘要模式 body 预览长度(#4:长评论的上下文经济性)。 */
const SUMMARY_PREVIEW_CHARS = 200

const IMAGE_MD_RE = /!\[[^\]]*\]\([^)]*\)/g
const TABLE_ROW_RE = /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/

function normalizeDirection(v) {
  if (v === undefined || v === null) return 'asc'
  if (DIRECTIONS.includes(v)) return v
  throw new GitcodeParamError(`direction 须为 asc 或 desc,收到:${JSON.stringify(v)}`)
}

/**
 * 摘要投影:保留定位/识别字段,body 压成预览 + 统计。
 * image_count 按 markdown 图片语法,table_count 按表格分隔行(每表恰一行);
 * 全文走 getComment 按 id 单条取。
 */
function summarizeItem(c) {
  const body = typeof c?.body === 'string' ? c.body : ''
  return {
    id: c?.id,
    discussion_id: c?.discussion_id,
    comment_type: c?.comment_type,
    created_at: c?.created_at,
    updated_at: c?.updated_at,
    author: c?.user?.login,
    body_preview: body.slice(0, SUMMARY_PREVIEW_CHARS),
    body_truncated: body.length > SUMMARY_PREVIEW_CHARS,
    body_length: body.length,
    image_count: (body.match(IMAGE_MD_RE) ?? []).length,
    table_count: body.split('\n').filter((line) => TABLE_ROW_RE.test(line)).length,
  }
}

/** comment 参数校验与归一:body 与 images 至少一个;images/mentions 是数组(后者 ≤20)。 */
export function normalizeCommentArgs({ owner, repo, number, body, images, mentions }) {
  requireName(owner, 'owner')
  requireName(repo, 'repo')
  requireNumber(number)
  if (body !== undefined && typeof body !== 'string') {
    throw new GitcodeParamError(`body 须为字符串(markdown 原文,工具内部负责 JSON 转义),收到:${typeof body}`)
  }
  if (images !== undefined && !Array.isArray(images)) {
    throw new GitcodeParamError(`images 须为字符串数组(本地图片路径),收到:${typeof images}`)
  }
  if ((body === undefined || body.trim() === '') && (images === undefined || images.length === 0)) {
    throw new GitcodeParamError('body 与 images 至少给一个(纯空评论会被服务端拒绝)。')
  }
  if (mentions !== undefined && !Array.isArray(mentions)) {
    throw new GitcodeParamError(`mentions 须为字符串数组(login 列表),收到:${typeof mentions}`)
  }
  if (Array.isArray(mentions)) {
    if (mentions.length > MENTIONS_MAX) {
      throw new GitcodeParamError(`mentions 至多 ${MENTIONS_MAX} 个,收到:${mentions.length}`)
    }
    for (const m of mentions) requireName(m, 'mentions 条目(login)')
  }
  return { owner, repo, number, body, images, mentions }
}

/**
 * 发评论(写)。images 存在时先批量上传,
 * 把 ![image-N](full_path) 依序追加到 body 尾部 → POST。
 * @returns {{id: number, body_length: number, images_count: number,
 *            pr_html_url: string, pr_html_url_derived: true, raw_comment_keys: string[]}}
 */
export async function createComment(args, { apiBase, token, cwd, sandbox, signal, fetchImpl }) {
  const a = normalizeCommentArgs(args)
  if (token === undefined || token === null || token === '') {
    throw new GitcodeParamError('评论需要有效 token:未解析到任何 token(GITCODE_TOKEN 或 git remote 内嵌凭据)。')
  }

  const uploaded = a.images !== undefined && a.images.length > 0
    ? await uploadImages({ owner: a.owner, repo: a.repo, paths: a.images }, { apiBase, token, cwd, sandbox, signal, fetchImpl })
    : []
  const parts = []
  if (a.body !== undefined && a.body.trim() !== '') parts.push(a.body)
  for (const [i, u] of uploaded.entries()) parts.push(`![image-${i + 1}](${u.full_path})`)
  const uniqueMentions = [...new Set(a.mentions ?? [])]
  if (uniqueMentions.length > 0) {
    parts.push(uniqueMentions.map((m) => `[@${m}](https://gitcode.com/${m})`).join(' '))
  }
  const finalBody = parts.join('\n\n')

  const r = await gitcodeRequest({
    method: 'POST',
    path: `/repos/${a.owner}/${a.repo}/pulls/${a.number}/comments`,
    token,
    body: { body: finalBody },
    signal, apiBase, fetchImpl,
  })
  const c = r.json
  // id 形状(2026-11-30 live 实测,fixture comment-post/comment-list 为证):
  //   POST 响应 3 keys {body, id, note_id}:id=discussion 线程 id(hex 字符串);
  //   note_id=数字评论 id,与 GET 列表元素的 id 同值(GET 元素另带 discussion_id 与 body)。
  //   回执的 id 用 GET 口径(note_id),读回/定位靠它;discussion_id 一并透出。
  const idOk = (v) => typeof v === 'number' || (typeof v === 'string' && v !== '')
  if (c === null || typeof c !== 'object' || (!idOk(c.note_id) && !idOk(c.id))) {
    throw new GitcodeParamError(`评论响应缺少 id/note_id 字段(API 形状变化?):${JSON.stringify(c)?.slice(0, 200)}`)
  }
  return {
    id: c.note_id ?? c.id,
    discussion_id: c.id,
    body_length: finalBody.length,
    images_count: uploaded.length,
    mentions: uniqueMentions,
    // PR 页 URL 推导(fixture 实证 UI 路径 merge_requests;评论锚点格式未知,不猜)
    pr_html_url: `https://gitcode.com/${a.owner}/${a.repo}/merge_requests/${a.number}`,
    pr_html_url_derived: true,
    raw_comment_keys: Object.keys(c).sort(),
  }
}

/**
 * 评论列表(读,单页)。items 原样(元素形状见 §2.2,fixture 为证);
 * 信封 {page, per_page, direction, count, has_more, auth, items[, summary]}。
 * direction=asc 默认(平台默认,时间升序);desc 最新在前。
 * summary=true 时 items 为摘要投影(见 summarizeItem),信封带 summary: true。
 */
export async function listComments(args, {
  apiBase, tokenState = null, signal, fetchImpl, onTokenStale,
}) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  requireNumber(args?.number)
  const page = intIn(args?.page, 'page', 1, 1000, 1)
  const per_page = intIn(args?.per_page, 'per_page', 1, PER_PAGE_MAX, PER_PAGE_DEFAULT)
  const direction = normalizeDirection(args?.direction)
  const summary = boolIn(args?.summary, 'summary')
  const qs = `page=${page}&per_page=${per_page}&direction=${direction}`
  const r = await readWithAuthFallback({
    path: `/repos/${args.owner}/${args.repo}/pulls/${args.number}/comments?${qs}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  if (!Array.isArray(r.json)) {
    throw new GitcodeParamError(`评论列表响应不是数组(API 形状变化?),拿到:${typeof r.json}`)
  }
  const out = {
    owner: args.owner,
    repo: args.repo,
    number: args.number,
    page,
    per_page,
    direction,
    count: r.json.length,
    has_more: r.json.length === per_page,
    auth: r.auth,
    items: summary ? r.json.map(summarizeItem) : r.json,
  }
  if (summary) out.summary = true
  return out
}

/**
 * 按 id 读单条评论全文(读,匿名降级;#10 诉求三选一之"按 id 直读")。
 * id 口径 = POST 回执 note_id / list 元素 id(数字),非 discussion_id。
 * 2026-12-03 实测端点:GET /repos/:owner/:repo/pulls/comments/:id
 * (仓库级全仓定位,不在 /pulls/:number 之下——后者 405;404 形状标准)。
 */
export async function getComment(args, {
  apiBase, tokenState = null, signal, fetchImpl, onTokenStale,
}) {
  requireName(args?.owner, 'owner')
  requireName(args?.repo, 'repo')
  const id = args?.id
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
    throw new GitcodeParamError(`id 必须是正整数(评论 note_id 口径),收到:${JSON.stringify(id)}`)
  }
  const r = await readWithAuthFallback({
    path: `/repos/${args.owner}/${args.repo}/pulls/comments/${id}`,
    tokenState, signal, apiBase, fetchImpl, onTokenStale,
  })
  const c = r.json
  if (c === null || typeof c !== 'object' || Array.isArray(c) || c.id === undefined) {
    throw new GitcodeParamError(`评论单条响应不是评论对象(API 形状变化?),拿到:${JSON.stringify(c)?.slice(0, 200)}`)
  }
  return { ...c, auth: r.auth }
}
