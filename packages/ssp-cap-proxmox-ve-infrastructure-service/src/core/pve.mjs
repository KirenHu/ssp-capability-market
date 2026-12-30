/**
 * Pure Proxmox VE (PVE2) HTTP/HTTPS API & Multipart Upload Engine.
 * Zero host SDK dependencies.
 */
import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { SandboxError } from '../lib/sandbox.mjs';

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const SENSITIVE_KEY = /(password|secret|token|passwd|privkey|private_key|private-key|ssh-keys|keyfile)/i;
const FORBIDDEN_HOST_FS_PREFIX = /^\/(?:etc|proc|sys|root|home|var|tmp|usr|bin|sbin|dev|boot)(?:\/|$)/i;

export class PveError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'PveError';
    this.code = code;
    this.status = status;
  }
}

export function redactPveSecrets(text, extraSecrets = []) {
  let out = String(text ?? '');
  for (const s of extraSecrets) {
    if (s && s.length >= 3) out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(/PVEAPIToken[=\s]+[^\s,;"]+/gi, 'PVEAPIToken=[REDACTED]');
  out = out.replace(/PVEAuthCookie=[^\s;"]+/gi, 'PVEAuthCookie=[REDACTED]');
  out = out.replace(/(Authorization\s*[:=]\s*)\S+(?:\s+\S+)?/gi, '$1[REDACTED]');
  out = out.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@');
  return out;
}

export function normalizeBaseUrl(input) {
  const value = String(input ?? '').trim();
  if (!value) {
    throw new PveError('E_PVE_NOT_CONFIGURED', 'Proxmox VE base_url (or PVE_BASE_URL) is required.', 400);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PveError('E_INVALID_URL', 'Proxmox VE base_url must be an absolute HTTP(S) URL.', 400);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new PveError('E_INVALID_URL', 'Proxmox VE base_url must use https:// or http://.', 400);
  }
  if (url.username || url.password) {
    throw new PveError(
      'E_EMBEDDED_CREDENTIALS',
      'Proxmox VE base_url must not contain embedded credentials; pass PVE_API_TOKEN instead.',
      400
    );
  }
  if (url.search || url.hash) {
    throw new PveError('E_INVALID_URL', 'Proxmox VE base_url must not contain a query string or fragment.', 400);
  }
  const normalized = url.toString().replace(/\/+$/, '');
  return normalized.endsWith('/api2/json') ? normalized.slice(0, -'/api2/json'.length) : normalized;
}

export function validatePveApiPath(apiPath) {
  const raw = String(apiPath ?? '').trim();
  if (!raw) {
    throw new PveError('E_INVALID_INPUT', 'api_path is required.', 400);
  }
  if (raw.includes('\0') || raw.includes('\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Illegal characters in api_path: ${raw}`);
  }
  const decoded = (() => {
    try { return decodeURIComponent(raw); } catch { return raw; }
  })();
  if (raw.includes('..') || decoded.includes('..')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Path traversal rejected in api_path: ${raw}`);
  }
  if (FORBIDDEN_HOST_FS_PREFIX.test(raw) || FORBIDDEN_HOST_FS_PREFIX.test(decoded)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Host filesystem path rejected in api_path: ${raw}`);
  }
  if (!raw.startsWith('/')) {
    throw new PveError('E_INVALID_INPUT', `api_path must start with '/' (got "${raw}").`, 400);
  }
  if (!/^\/[A-Za-z0-9._/@:+-]*$/.test(raw)) {
    throw new PveError('E_INVALID_INPUT', `Invalid characters in api_path: "${raw}".`, 400);
  }
  return raw;
}

export function api2JsonUrl(baseUrl, apiPath) {
  return `${baseUrl}/api2/json${apiPath}`;
}

export function toFormValue(value) {
  if (Array.isArray(value)) return value.map((item) => String(item)).join(',');
  if (typeof value === 'boolean') return value ? '1' : '0';
  return String(value);
}

export function sanitize(value, key) {
  if (typeof key === 'string' && SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = sanitize(value[k], k);
    return out;
  }
  return value;
}

export function errorDetail(text, secrets = []) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const parts = [];
      if (typeof parsed.message === 'string') parts.push(parsed.message);
      if (parsed.errors && typeof parsed.errors === 'object') {
        for (const [k, v] of Object.entries(parsed.errors)) parts.push(`${k}: ${v}`);
      }
      if (parts.length) {
        return redactPveSecrets(parts.join('; ').replace(/[\r\n\t]+/g, ' ').slice(0, 400), secrets);
      }
    }
  } catch {}
  const stripped = String(text ?? '').replace(/<[^>]+>/g, ' ').replace(/[\r\n\t\s]+/g, ' ').trim();
  return redactPveSecrets(stripped.slice(0, 400) || 'no error details', secrets);
}

function collectBody(response) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    response.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_RESPONSE_BYTES) {
        done = true;
        response.destroy(new PveError('E_RESPONSE_TOO_LARGE', `Proxmox VE response exceeds ${MAX_RESPONSE_BYTES}-byte limit.`, 502));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      if (done) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    response.on('error', reject);
  });
}

export function rawRequest({ url, method, headers, body, rejectUnauthorized = true, signal }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (body !== undefined && body !== null && reqHeaders['Content-Length'] === undefined) {
      reqHeaders['Content-Length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.length);
    }
    let u;
    try {
      u = new URL(url);
    } catch {
      reject(new PveError('E_INVALID_URL', `Invalid request URL: ${JSON.stringify(url)}`, 400));
      return;
    }
    const isHttps = u.protocol === 'https:';
    const agent = isHttps ? new https.Agent({ rejectUnauthorized }) : new http.Agent();
    const req = (isHttps ? https : http).request(
      u,
      { method, headers: reqHeaders, agent, timeout: REQUEST_TIMEOUT_MS },
      (res) => {
        collectBody(res).then(
          (text) => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }),
          reject
        );
      }
    );
    req.on('timeout', () => req.destroy(new PveError('E_TIMEOUT', `Proxmox VE request timed out: ${method} ${u.pathname}`, 504)));
    req.on('error', (err) => reject(err));
    if (signal) {
      if (signal.aborted) req.destroy(new Error('request cancelled'));
      else signal.addEventListener('abort', () => req.destroy(new Error('request cancelled')), { once: true });
    }
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

function buildAuthHeader(token) {
  const raw = String(token ?? process.env.PVE_API_TOKEN ?? '').trim();
  if (!raw) {
    throw new PveError(
      'E_PVE_AUTH_REQUIRED',
      'PVE_API_TOKEN (format user@realm!tokenid=secret) is required.',
      401
    );
  }
  const secretPart = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : raw;
  const authVal = /^PVEAPIToken[=\s]/i.test(raw) ? raw : `PVEAPIToken=${raw}`;
  return {
    header: { Authorization: authVal },
    secrets: [raw, secretPart, authVal].filter((s) => s && s.length >= 3),
  };
}

export async function pveRequest({
  baseUrl,
  method = 'GET',
  apiPath,
  params = {},
  token,
  allowInsecureTls = false,
  signal,
}) {
  const normalizedBase = normalizeBaseUrl(baseUrl ?? process.env.PVE_BASE_URL);
  const cleanPath = validatePveApiPath(apiPath);
  const upperMethod = String(method || 'GET').toUpperCase();
  const { header: authHeader, secrets } = buildAuthHeader(token);

  const url = new URL(api2JsonUrl(normalizedBase, cleanPath));
  let body;
  const useQuery = upperMethod === 'GET' || upperMethod === 'DELETE';
  if (useQuery) {
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) url.searchParams.append(k, toFormValue(v));
    }
  } else {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) sp.append(k, toFormValue(v));
    }
    body = sp.toString();
  }

  let remaining = upperMethod === 'GET' ? 2 : 1;
  for (;;) {
    const headers = { Accept: 'application/json', ...authHeader };
    if (body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';

    let res;
    try {
      res = await rawRequest({
        url: url.toString(),
        method: upperMethod,
        headers,
        body,
        rejectUnauthorized: !allowInsecureTls,
        signal,
      });
    } catch (error) {
      if (remaining > 1) {
        remaining -= 1;
        continue;
      }
      throw new PveError(
        error?.code || 'E_PVE_NETWORK',
        `Proxmox VE request failed (${upperMethod} ${cleanPath}): ${redactPveSecrets(error?.message ?? error, secrets)}`,
        error?.status || 502
      );
    }

    if (res.status >= 200 && res.status < 300) {
      if (!res.text) return { status: res.status, data: null };
      let parsed;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        return { status: res.status, data: redactPveSecrets(res.text, secrets) };
      }
      const data = parsed && Object.hasOwn(parsed, 'data') ? parsed.data : parsed;
      return { status: res.status, data: sanitize(data) };
    }

    if (remaining > 1 && RETRYABLE_STATUS.has(res.status)) {
      remaining -= 1;
      continue;
    }

    throw new PveError(
      res.status === 401 ? 'E_PVE_UNAUTHORIZED' : 'E_PVE_HTTP_ERROR',
      `Proxmox VE API ${res.status} ${upperMethod} ${cleanPath}: ${errorDetail(res.text, secrets)}`,
      res.status
    );
  }
}

export async function pveStorageUpload({
  baseUrl,
  node,
  storage,
  content,
  filePath,
  token,
  sandbox,
  allowInsecureTls = false,
  signal,
}) {
  const cleanNode = String(node ?? '').trim();
  const cleanStorage = String(storage ?? '').trim();
  const cleanContent = String(content ?? '').trim();
  if (!cleanNode || !/^[A-Za-z0-9._-]+$/.test(cleanNode)) {
    throw new PveError('E_INVALID_INPUT', 'Valid PVE node name is required.', 400);
  }
  if (!cleanStorage || !/^[A-Za-z0-9._-]+$/.test(cleanStorage)) {
    throw new PveError('E_INVALID_INPUT', 'Valid PVE storage name is required.', 400);
  }
  if (!['iso', 'vztmpl'].includes(cleanContent)) {
    throw new PveError('E_INVALID_INPUT', 'content must be "iso" or "vztmpl".', 400);
  }
  if (!sandbox || typeof sandbox.resolve !== 'function') {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Tenant sandbox is required for storage upload.');
  }

  const absFile = sandbox.resolve(String(filePath ?? ''), { mustExist: true, allowRoot: false });
  const filename = basename(absFile);
  const fileBytes = await readFile(absFile);
  const normalizedBase = normalizeBaseUrl(baseUrl ?? process.env.PVE_BASE_URL);
  const { header: authHeader, secrets } = buildAuthHeader(token);

  const boundary = `----sspPve${Date.now().toString(16)}`;
  const headerParts = Buffer.from(
    [
      `--${boundary}\r\n`,
      `Content-Disposition: form-data; name="content"\r\n\r\n`,
      `${cleanContent}\r\n`,
      `--${boundary}\r\n`,
      `Content-Disposition: form-data; name="filename"; filename="${filename}"\r\n`,
      'Content-Type: application/octet-stream\r\n\r\n',
    ].join('')
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([headerParts, fileBytes, footer]);

  const url = api2JsonUrl(
    normalizedBase,
    `/nodes/${encodeURIComponent(cleanNode)}/storage/${encodeURIComponent(cleanStorage)}/upload`
  );
  const res = await rawRequest({
    url,
    method: 'POST',
    headers: {
      Accept: 'application/json',
      ...authHeader,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
    rejectUnauthorized: !allowInsecureTls,
    signal,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new PveError(
      'E_PVE_UPLOAD_FAILED',
      `Proxmox VE upload failed (${res.status}): ${errorDetail(res.text, secrets)}`,
      res.status
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    return { status: res.status, upid: res.text.trim() };
  }
  const upid = typeof parsed?.data === 'string' ? parsed.data : String(parsed?.upid ?? res.text.trim());
  return { status: res.status, upid };
}
