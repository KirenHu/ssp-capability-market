/**
 * Google Drive client for the SSP Google Drive plugin.
 *
 * This module deliberately imports nothing from DeepSeek Harness: it only needs
 * a credential store with `readRecord` / `modifyRecord` / `deleteRecord`, so it
 * can be exercised outside the Harness (see test/smoke.mjs). The Host plugin in
 * index.js supplies `ctx.credentials`.
 *
 * Auth model: OAuth 2.0 authorization code with PKCE, desktop-app client, and a
 * loopback redirect (`http://127.0.0.1:<port>/oauth2callback`). Google accepts
 * that redirect for Desktop app clients without registering each port. The
 * grant (refresh token + short-lived access token) is written to the SSP
 * credential store; the OAuth client id/secret live there too, never in the
 * plugin configuration.
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open as openFileHandle, readFile as readLocalFile, stat as statLocalFile } from 'node:fs/promises'
import path from 'node:path'

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive'

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3'
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3'

const CLIENT_RECORD = 'ssp-google-drive/oauth-client'
const GRANT_RECORD = 'ssp-google-drive/grant'

const LOGIN_TTL_MS = 15 * 60 * 1000
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024
const MAX_TEXT_BYTES = 400 * 1024

const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,parents,webViewLink,trashed'

const NATIVE_DOCUMENTS = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
}

const DOWNLOAD_EXPORTS = {
  'application/vnd.google-apps.document': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.google-apps.spreadsheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.google-apps.presentation': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.google-apps.drawing': 'image/png',
}

const TEXT_LIKE_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|ecmascript|x-httpd-php|sql|graphql|rtf|toml|markdown|x-sh|x-python|x-ruby|x-perl))|(?:^|\/)(csv|json|xml|yaml|yml|md|markdown|txt|log|ini|toml|html|htm|srt|vtt|svg)$/i

const MIME_BY_EXTENSION = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function base64url(value) {
  return Buffer.from(value).toString('base64url')
}

function abortError() {
  const error = new Error('cancelled')
  error.name = 'AbortError'
  return error
}

function delay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function deadlineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return timeout
  return AbortSignal.any([signal, timeout])
}

/** Escape a literal for a Drive query string. */
export function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/** Guess a MIME type from a file extension; octet-stream when unknown. */
export function guessMimeType(filePath) {
  return MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/** Whether a MIME type is text-like enough to read as UTF-8 text. */
export function isTextLike(mimeType) {
  return typeof mimeType === 'string' && TEXT_LIKE_MIME.test(mimeType)
}

/**
 * Read at most `maxBytes` from a fetch Response body as UTF-8 text.
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
async function readLimitedText(response, maxBytes, signal) {
  const reader = response.body?.getReader()
  if (!reader) return { text: '', bytes: 0, truncated: false }
  const chunks = []
  let bytes = 0
  let truncated = false
  try {
    for (;;) {
      if (signal?.aborted) throw abortError()
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      const remaining = maxBytes - bytes
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
        bytes += Math.max(remaining, 0)
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(chunk)
      bytes += chunk.length
    }
  } finally {
    reader.releaseLock?.()
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated }
}

async function readErrorDetail(response) {
  let text = ''
  try {
    text = await response.text()
  } catch {
    return { message: response.statusText || `HTTP ${response.status}`, status: response.status, reason: undefined }
  }
  try {
    const parsed = JSON.parse(text)
    const error = parsed?.error
    if (error && typeof error === 'object') {
      const reason = Array.isArray(error.errors) ? error.errors[0]?.reason : undefined
      return { message: error.message || text.slice(0, 500), status: error.code || response.status, reason }
    }
  } catch {
    // fall through to raw text
  }
  return { message: text.slice(0, 500) || response.statusText || `HTTP ${response.status}`, status: response.status, reason: undefined }
}

function openInBrowser() { throw new Error("Headless SSP runtime forbids launching desktop browsers"); }

const SIGN_IN_REQUIRED = 'Google Drive is not signed in. Call gdrive_login_start to sign in.'

/** Google Drive operations, sign-in, and credential storage for one plugin instance. */
export class DriveService {
  /** @param credentials - credential store: readRecord, modifyRecord, deleteRecord. */
  constructor(credentials, options = {}) {
    if (!credentials || typeof credentials.readRecord !== 'function'
      || typeof credentials.modifyRecord !== 'function' || typeof credentials.deleteRecord !== 'function') {
      throw new Error('the Google Drive plugin requires a credentials provider')
    }
    this.credentials = credentials
    this.pending = null
    this.refreshing = null
    this.driveBase = (options.driveBase || DRIVE_BASE).replace(/\/+$/, '')
    this.uploadBase = (options.uploadBase || UPLOAD_BASE).replace(/\/+$/, '')
    this.tokenEndpoint = (options.tokenEndpoint || TOKEN_ENDPOINT).replace(/\/+$/, '')
    this.sandbox = options.sandbox || null
  }

  // ---------------------------------------------------------------- records

  async readClient() {
    const record = await this.credentials.readRecord(CLIENT_RECORD)
    if (record?.kind !== 'grant' || typeof record.payload !== 'object' || record.payload === null) return undefined
    const payload = record.payload
    if (typeof payload.clientId !== 'string' || payload.clientId === '') return undefined
    return {
      clientId: payload.clientId,
      clientSecret: typeof payload.clientSecret === 'string' ? payload.clientSecret : '',
      projectId: typeof payload.projectId === 'string' ? payload.projectId : '',
    }
  }

  async saveClient(client) {
    await this.credentials.modifyRecord(CLIENT_RECORD, async () => ({
      kind: 'grant',
      payload: { clientId: client.clientId, clientSecret: client.clientSecret ?? '', projectId: client.projectId ?? '' },
    }))
  }

  async requireClient() {
    const client = await this.readClient()
    if (client === undefined) {
      throw new Error('No Google OAuth client is saved. Call gdrive_setup with the path to a Google OAuth desktop client JSON.')
    }
    return client
  }

  async readGrant() {
    const record = await this.credentials.readRecord(GRANT_RECORD)
    if (record?.kind !== 'grant' || typeof record.payload !== 'object' || record.payload === null) return undefined
    const payload = record.payload
    if (typeof payload.refreshToken !== 'string' || payload.refreshToken === '') return undefined
    return {
      refreshToken: payload.refreshToken,
      accessToken: typeof payload.accessToken === 'string' ? payload.accessToken : '',
      expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : 0,
      scope: typeof payload.scope === 'string' ? payload.scope : DRIVE_SCOPE,
      tokenType: typeof payload.tokenType === 'string' ? payload.tokenType : 'Bearer',
      obtainedAt: typeof payload.obtainedAt === 'number' ? payload.obtainedAt : 0,
    }
  }

  async saveGrant(grant) {
    await this.credentials.modifyRecord(GRANT_RECORD, async () => ({ kind: 'grant', payload: { ...grant } }))
  }

  async deleteRecord(key) {
    try {
      await this.credentials.deleteRecord(key)
    } catch {
      // Absent records are fine to remove again.
    }
  }

  /** Remove the OAuth client, the grant, and any in-flight sign-in. */
  async disconnect() {
    await this.closePending()
    await this.deleteRecord(GRANT_RECORD)
    await this.deleteRecord(CLIENT_RECORD)
  }

  // ------------------------------------------------------------------ setup

  /** Import an OAuth client from a downloaded Google client JSON file. */
  async configureFromFile(filePath) {
    const text = await readLocalFile(path.resolve(filePath), 'utf8')
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`${filePath} is not a Google OAuth client JSON file`)
    }
    const app = parsed?.installed ?? parsed?.web
    if (!app || typeof app.client_id !== 'string' || app.client_id === '') {
      throw new Error('The JSON must contain an "installed" (Desktop app) OAuth client with a client_id')
    }
    await this.saveClient({ clientId: app.client_id, clientSecret: typeof app.client_secret === 'string' ? app.client_secret : '', projectId: typeof app.project_id === 'string' ? app.project_id : '' })
    return { clientId: app.client_id, source: 'file' }
  }

  /** Save credentials supplied directly instead of through a JSON file. */
  async configureExplicit({ clientId, clientSecret }) {
    if (typeof clientId !== 'string' || clientId.trim() === '') throw new Error('clientId must be a non-empty string')
    await this.saveClient({ clientId: clientId.trim(), clientSecret: typeof clientSecret === 'string' ? clientSecret.trim() : '' })
    return { clientId: clientId.trim(), source: 'arguments' }
  }

  // ------------------------------------------------------------------- auth

  /**
   * Start the OAuth loopback flow and return the authorization URL.
   * The URL must reach the user before the flow can be finished, which is why
   * starting and finishing are separate steps.
   */
  async startLogin() { throw new Error("Headless SSP runtime does not support interactive browser OAuth"); }
  async finishLogin() { throw new Error("Headless SSP runtime does not support interactive browser OAuth"); }
  async closePending() {}

  // ----------------------------------------------------------------- tokens

  async tokenRequest(fields, { signal } = {}) {
    const body = new URLSearchParams()
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== '') body.set(key, String(value))
    }
    const response = await fetch(this.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: deadlineSignal(signal, 30_000),
    })
    const text = await response.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
    if (!response.ok || (typeof data?.access_token !== 'string' && typeof data?.refresh_token !== 'string')) {
      const reason = data?.error_description || data?.error || text.slice(0, 300) || `HTTP ${response.status}`
      const error = new Error(`Google token request failed: ${reason}`)
      error.tokenError = data?.error
      throw error
    }
    return data
  }

  async refreshAccessToken(signal) {
    if (this.refreshing !== null) return this.refreshing
    const refresh = (async () => {
      const grant = await this.readGrant()
      if (grant === undefined) throw new Error(SIGN_IN_REQUIRED)
      if (grant.accessToken !== '' && grant.expiresAt > Date.now() + 60_000) return grant.accessToken
      const client = await this.requireClient()
      let tokens
      try {
        tokens = await this.tokenRequest({
          grant_type: 'refresh_token',
          refresh_token: grant.refreshToken,
          client_id: client.clientId,
          client_secret: client.clientSecret,
        }, { signal })
      } catch (error) {
        if (error.tokenError === 'invalid_grant') {
          await this.deleteRecord(GRANT_RECORD)
          throw new Error('The Google sign-in expired or was revoked. Call gdrive_login_start to sign in again.')
        }
        throw error
      }
      const accessToken = tokens.access_token
      if (typeof accessToken !== 'string' || accessToken === '') throw new Error('Google returned no access token')
      const expiresAt = Date.now() + (Number(tokens.expires_in) || 3600) * 1000
      await this.saveGrant({
        ...grant,
        accessToken,
        expiresAt,
        scope: typeof tokens.scope === 'string' ? tokens.scope : grant.scope,
        tokenType: typeof tokens.token_type === 'string' ? tokens.token_type : grant.tokenType,
        refreshToken: typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' ? tokens.refresh_token : grant.refreshToken,
      })
      return accessToken
    })()
    this.refreshing = refresh
    try {
      return await refresh
    } finally {
      if (this.refreshing === refresh) this.refreshing = null
    }
  }

  async ensureAccessToken(signal) {
    const grant = await this.readGrant()
    if (grant === undefined) throw new Error(SIGN_IN_REQUIRED)
    if (grant.accessToken !== '' && grant.expiresAt > Date.now() + 60_000) return grant.accessToken
    return this.refreshAccessToken(signal)
  }

  // ------------------------------------------------------------------- HTTP

  async request(method, pathAndQuery, { body, headers, base = this.driveBase, signal, timeoutMs = 60_000 } = {}) {
    const accessToken = await this.ensureAccessToken(signal)
    const response = await fetch(`${base}${pathAndQuery}`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, ...headers },
      body,
      signal: deadlineSignal(signal, timeoutMs),
    })
    if (!response.ok) {
      const detail = await readErrorDetail(response)
      const safeMsg = String(detail.message || '').split(accessToken).join('[REDACTED]')
      const error = new Error(`Google Drive: ${safeMsg} (HTTP ${detail.status})${detail.reason ? ` [${detail.reason}]` : ''}`)
      error.status = detail.status
      error.reason = detail.reason
      throw error
    }
    return response
  }

  async requestJson(method, pathAndQuery, options = {}) {
    const response = await this.request(method, pathAndQuery, options)
    return response.json()
  }

  // ------------------------------------------------------------------ Drive

  async about(signal) {
    return this.requestJson('GET', '/about?fields=user(displayName,emailAddress),storageQuota(limit,usage)', { signal })
  }

  async listFiles({ query, nameContains, mimeType, folderId, pageSize = 25, pageToken, includeTrashed = false, orderBy, signal } = {}) {
    const conditions = []
    if (includeTrashed !== true) conditions.push('trashed = false')
    if (folderId) conditions.push(`'${escapeDriveQuery(folderId)}' in parents`)
    if (nameContains) conditions.push(`name contains '${escapeDriveQuery(nameContains)}'`)
    if (mimeType) conditions.push(`mimeType = '${escapeDriveQuery(mimeType)}'`)
    if (query) conditions.push(`(${query})`)
    const parameters = new URLSearchParams({
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      pageSize: String(Math.min(Math.max(Number(pageSize) || 25, 1), 100)),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    })
    if (conditions.length > 0) parameters.set('q', conditions.join(' and '))
    if (orderBy) parameters.set('orderBy', orderBy)
    if (pageToken) parameters.set('pageToken', pageToken)
    const data = await this.requestJson('GET', `/files?${parameters.toString()}`, { signal })
    const files = Array.isArray(data?.files) ? data.files.map(pickFileFields) : []
    return { files, nextPageToken: typeof data?.nextPageToken === 'string' ? data.nextPageToken : undefined }
  }

  async getFile(fileId, signal) {
    const parameters = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })
    const file = await this.requestJson('GET', `/files/${encodeURIComponent(fileId)}?${parameters.toString()}`, { signal })
    return pickFileFields(file)
  }

  async readTextFile(fileId, { maxBytes = 100_000, signal } = {}) {
    const limit = Math.min(Math.max(Number(maxBytes) || 100_000, 1_000), MAX_TEXT_BYTES)
    const file = await this.getFile(fileId, signal)
    const exportMimeType = NATIVE_DOCUMENTS[file.mimeType]
    let response
    let exported = undefined
    if (exportMimeType !== undefined) {
      exported = exportMimeType
      response = await this.request('GET', `/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportMimeType)}`, { signal, timeoutMs: 120_000 })
    } else if (isTextLike(file.mimeType)) {
      response = await this.request('GET', `/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { signal, timeoutMs: 120_000 })
    } else {
      throw new Error(`${file.name} is ${file.mimeType || 'a binary file'}, not text. Use gdrive_download instead.`)
    }
    const { text, bytes, truncated } = await readLimitedText(response, limit, signal)
    return { fileId, name: file.name ?? fileId, mimeType: file.mimeType ?? '', exportedMimeType: exported, text, bytes, truncated }
  }

  async createFolder(name, parentId, signal) {
    const metadata = { name, mimeType: 'application/vnd.google-apps.folder' }
    if (parentId) metadata.parents = [parentId]
    const parameters = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })
    const file = await this.requestJson('POST', `/files?${parameters.toString()}`, {
      body: JSON.stringify(metadata),
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      signal,
    })
    return pickFileFields(file)
  }

  async trashFile(fileId, signal) {
    const parameters = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })
    const file = await this.requestJson('PATCH', `/files/${encodeURIComponent(fileId)}?${parameters.toString()}`, {
      body: JSON.stringify({ trashed: true }),
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      signal,
    })
    return pickFileFields(file)
  }

  async uploadFile(localPath, { name, parentId, mimeType, signal } = {}) {
    const absolutePath = this.sandbox ? this.sandbox.resolve(localPath, { mustExist: true, allowRoot: false }) : path.resolve(localPath)
    const stats = await statLocalFile(absolutePath)
    if (!stats.isFile()) throw new Error(`${localPath} is not a file`)
    if (stats.size > MAX_UPLOAD_BYTES) {
      throw new Error(`${absolutePath} is ${stats.size} bytes; the upload limit is ${MAX_UPLOAD_BYTES} bytes`)
    }
    const content = await readLocalFile(absolutePath)
    const resolvedMimeType = mimeType || guessMimeType(absolutePath)
    const metadata = { name: name || path.basename(absolutePath) }
    if (parentId) metadata.parents = [parentId]
    const parameters = new URLSearchParams({ uploadType: 'resumable', fields: FILE_FIELDS, supportsAllDrives: 'true' })
    const accessToken = await this.ensureAccessToken(signal)
    const init = await fetch(`${this.uploadBase}/files?${parameters.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': resolvedMimeType,
        'X-Upload-Content-Length': String(content.length),
      },
      body: JSON.stringify(metadata),
      signal: deadlineSignal(signal, 60_000),
    })
    if (!init.ok) {
      const detail = await readErrorDetail(init)
      throw new Error(`Google Drive: ${String(detail.message || "").split(accessToken).join("[REDACTED]")} (HTTP ${detail.status})`)
    }
    const location = init.headers.get('location')
    if (!location) throw new Error('Google Drive did not return an upload URL')
    const upload = await fetch(location, {
      method: 'PUT',
      headers: { 'Content-Type': resolvedMimeType },
      body: content,
      signal: deadlineSignal(signal, 300_000),
    })
    if (!upload.ok) {
      const detail = await readErrorDetail(upload)
      throw new Error(`Google Drive upload failed: ${detail.message} (HTTP ${detail.status})`)
    }
    return pickFileFields(await upload.json())
  }

  async downloadFile(fileId, localPath, { exportMimeType, overwrite = false, signal } = {}) {
    const target = this.sandbox ? this.sandbox.resolve(localPath, { mustExist: false, allowRoot: false }) : path.resolve(localPath)
    const file = await this.getFile(fileId, signal)
    const isNative = file.mimeType.startsWith('application/vnd.google-apps.')
    let response
    let exported = undefined
    if (isNative) {
      exported = exportMimeType || DOWNLOAD_EXPORTS[file.mimeType]
      if (exported === undefined) {
        throw new Error(`${file.name ?? fileId} (${file.mimeType}) cannot be downloaded; pass exportMimeType`)
      }
      response = await this.request('GET', `/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exported)}`, { signal, timeoutMs: 300_000 })
    } else {
      response = await this.request('GET', `/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { signal, timeoutMs: 300_000 })
    }
    await mkdir(path.dirname(target), { recursive: true })
    let handle
    try {
      handle = await openFileHandle(target, overwrite ? 'w' : 'wx')
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`${target} already exists; pass overwrite: true to replace it`)
      throw error
    }
    const reader = response.body?.getReader()
    let bytes = 0
    try {
      if (reader) {
        for (;;) {
          if (signal?.aborted) throw abortError()
          const { done, value } = await reader.read()
          if (done) break
          await handle.write(value)
          bytes += value.length
        }
      }
    } finally {
      await handle.close()
    }
    return { fileId, name: file.name ?? fileId, mimeType: file.mimeType ?? '', exportedMimeType: exported, path: target, bytes }
  }
}

/** Keep only declared file fields and drop undefined values for JSON outputs. */
function pickFileFields(file) {
  const picked = {}
  if (file === null || typeof file !== 'object') return picked
  if (typeof file.id === 'string') picked.id = file.id
  if (typeof file.name === 'string') picked.name = file.name
  if (typeof file.mimeType === 'string') picked.mimeType = file.mimeType
  if (typeof file.size === 'string') picked.size = file.size
  if (typeof file.modifiedTime === 'string') picked.modifiedTime = file.modifiedTime
  if (Array.isArray(file.parents)) picked.parents = file.parents.filter((parent) => typeof parent === 'string')
  if (typeof file.webViewLink === 'string') picked.webViewLink = file.webViewLink
  if (typeof file.trashed === 'boolean') picked.trashed = file.trashed
  return picked
}
