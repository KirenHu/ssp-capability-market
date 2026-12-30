/**
 * 图片上传(attachment 图床):POST /repos/:owner/:repo/img/upload。
 *
 * P5 需求书 §2.1 实测事实:
 *   - 收 JSON base64(非 multipart):{"body": "<base64>", "file_name": "x.png"}
 *   - Bearer PAT 认证,不允许匿名;响应 {success, path, full_path}
 *   - full_path 匿名公网可读 → 可嵌任何 markdown(PR body、评论、issue)
 *   - 无 push 权限也能传 → 目标仓只受 token 自身权限约束
 *
 * 红线(P5 §5):full_path 是匿名公网可读资产——上传前调用方(agent)必须确认
 * 图片不含 token、密钥、内部敏感信息;工具描述里已写明。
 *
 * @module gitcode-mr-tools/upload
 */

import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { gitcodeRequest, GitcodeApiError } from './api.js'
import {
  GitcodeParamError, IMAGE_MAX_BYTES, IMAGE_PATHS_MAX, requireName,
} from './conventions.js'

/** file_name 规范化(§4:进 URL 路径,防御字符集未知项 §8-4):
 * basename → 非 [a-z0-9._-] 替换为 '-' → 小写;剥掉 '-'/'.' 后无字母数字 → 兜底 image.png。 */
export function normalizeFileName(filePath) {
  const normalized = basename(String(filePath))
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
  return /[a-z0-9]/.test(normalized.replace(/[.-]/g, '')) ? normalized : 'image.png'
}

/**
 * 读回核验(2026-11-30 live 实测的平台行为防御):
 *   - 部分对象上传 success 但 raw 通道**当场**返回占位 SVG(200 + image/svg+xml);
 *   - 未嵌进评论/issue 的 attachment 若干分钟后降级为占位(引用保活:嵌进评论的图持久)。
 * 核验 = 匿名 GET(403/401 → PAT GET):HTTP 200 + content-type image/* + content-length === 源 size。
 * @returns {Promise<{ok: true, auth: 'anonymous'|'bearer'}|{ok: false, reason: string}>}
 */
async function verifyAttachment({ full, size, token, signal, fetchImpl = fetch }) {
  for (const t of [null, token]) {
    let res
    try {
      res = await fetchImpl(full, {
        headers: t !== null ? { Authorization: `Bearer ${t}`, Accept: '*/*' } : { Accept: '*/*' },
        signal,
      })
    } catch (e) {
      return { ok: false, reason: `读回请求失败:${e instanceof Error ? e.message : String(e)}` }
    }
    if (res.status === 401 || res.status === 403) continue // 匿名被拒 → 试 PAT(私仓语义)
    if (res.status !== 200) return { ok: false, reason: `读回 HTTP ${res.status}(非 200)` }
    const ct = res.headers.get('content-type') ?? ''
    if (!ct.startsWith('image/')) return { ok: false, reason: `读回 content-type=${ct}(占位/非图片)` }
    const len = Number(res.headers.get('content-length'))
    if (Number.isFinite(len) && len !== size) return { ok: false, reason: `读回长度 ${len} ≠ 源 ${size}` }
    return { ok: true, auth: t !== null ? 'bearer' : 'anonymous' }
  }
  return { ok: false, reason: '匿名与 PAT 读回均被拒(私仓且 token 无权限?)' }
}

/** 单张上传。先本地预检(不打服务端就报 PARAM);
 * 上传后读回核验,当场占位的对象重传一次,仍失败抛错——不让坏 URL 流向评论。 */
export async function uploadImage({ owner, repo, filePath }, {
  apiBase, token, cwd, sandbox, signal, fetchImpl = fetch,
}) {
  requireName(owner, 'owner')
  requireName(repo, 'repo')
  if (token === undefined || token === null || token === '') {
    throw new GitcodeParamError('上传需要有效 token:未解析到任何 token(GITCODE_TOKEN 或 git remote 内嵌凭据)。')
  }
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new GitcodeParamError(`filePath 必须是非空字符串,收到:${JSON.stringify(filePath)}`)
  }
  if (!sandbox) throw new GitcodeParamError('uploadImage requires tenant sandbox context');
  const abs = sandbox.resolve(filePath, { mustExist: true, allowRoot: false })

  // 客户端预检:存在/常规文件/非空/≤20MB——超限直接 PARAM,不拿几十 MB 打服务端
  let st
  try {
    st = await stat(abs)
  } catch (e) {
    throw new GitcodeParamError(`图片文件不可读(${e.code ?? e.message}):${filePath}(基准目录 ${cwd ?? '进程 cwd'})`)
  }
  if (!st.isFile()) throw new GitcodeParamError(`不是常规文件(目录或设备?):${filePath}`)
  if (st.size === 0) throw new GitcodeParamError(`图片文件为空:${filePath}`)
  if (st.size > IMAGE_MAX_BYTES) {
    throw new GitcodeParamError(`图片超过 20MB 限制(${(st.size / 1024 / 1024).toFixed(1)}MB):${filePath}`)
  }

  const file_name = normalizeFileName(filePath)
  const buf = await readFile(abs)
  let last = null
  let lastReason = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await gitcodeRequest({
      method: 'POST',
      path: `/repos/${owner}/${repo}/img/upload`,
      token,
      body: { body: buf.toString('base64'), file_name },
      signal, apiBase, fetchImpl,
    })
    const full = r.json?.full_path
    if (r.json === null || typeof r.json !== 'object' || typeof full !== 'string' || full === '') {
      throw new GitcodeParamError(`img/upload 响应缺 full_path(API 形状变化?):${JSON.stringify(r.json)?.slice(0, 200)}`)
    }
    last = { file_name, size: st.size, path: r.json.path, full_path: full }
    const v = await verifyAttachment({ full, size: st.size, token, signal, fetchImpl })
    if (v.ok) return { ...last, verified: v.auth }
    lastReason = v.reason
  }
  throw new GitcodeApiError(200, {
    error_message: `img/upload 两次成功但读回核验均失败(${lastReason}):${last.full_path} 可能是占位对象,勿嵌入评论。`,
  })
}

/** 批量上传(逐张;数量超上限整体拒绝)。 */
export async function uploadImages({ owner, repo, paths }, opts) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new GitcodeParamError('paths 必须是非空字符串数组(本地图片路径)。')
  }
  if (paths.length > IMAGE_PATHS_MAX) {
    throw new GitcodeParamError(`paths 数量 ${paths.length} 超上限 ${IMAGE_PATHS_MAX}(agent 失控保险)。`)
  }
  const out = []
  for (const p of paths) {
    out.push(await uploadImage({ owner, repo, filePath: p }, opts))
  }
  return out
}
