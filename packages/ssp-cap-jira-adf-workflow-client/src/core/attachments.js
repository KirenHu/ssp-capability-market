/** Download ticket attachments, upload comment attachments, and map sandboxed local files. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { apiBase, redactJiraSecrets } from './config.js';

const MAX_BYTES = 10 * 1024 * 1024;

const MEDIA_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
  zip: 'application/zip',
};

export function mediaTypeFor(filename) {
  return MEDIA_TYPES[extname(filename).slice(1).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Read local file paths strictly confined to tenant sandbox into upload payloads (capped at 10 files / 10 MB each).
 */
export function filesFromPaths(paths, sandbox) {
  if (!sandbox || typeof sandbox.resolve !== 'function') {
    throw new Error('Tenant sandbox is required to read attachment files.');
  }
  const files = [];
  for (const relPath of (paths ?? []).slice(0, 10)) {
    const absPath = sandbox.resolve(String(relPath), { mustExist: true, allowRoot: false });
    const bytes = readFileSync(absPath);
    if (bytes.length > MAX_BYTES) throw new Error(`${basename(absPath)} is larger than 10 MB.`);
    files.push({ bytes, filename: basename(absPath), mediaType: mediaTypeFor(absPath) });
  }
  return files;
}

export function filesFromImages(images) {
  return (images ?? [])
    .filter((image) => image?.type === 'image' && typeof image.data === 'string')
    .slice(0, 10)
    .map((image) => ({
      bytes: Buffer.from(image.data, 'base64'),
      filename: image.name ?? `screenshot.${(image.mediaType ?? 'image/png').split('/')[1] ?? 'png'}`,
      mediaType: image.mediaType ?? 'image/png',
    }));
}

export async function uploadAttachments(config, key, files) {
  if (files.length === 0) return [];
  const form = new FormData();
  for (const file of files) {
    form.append('file', new Blob([file.bytes], { type: file.mediaType }), file.filename);
  }
  const response = await fetch(`${apiBase(config)}/issue/${encodeURIComponent(key)}/attachments`, {
    method: 'POST',
    headers: {
      authorization: config.authorization,
      'X-Atlassian-Token': 'no-check',
      accept: 'application/json',
    },
    body: form,
  });
  if (!response.ok) {
    const detail = redactJiraSecrets((await response.text()).slice(0, 300), config);
    throw new Error(`Jira ${response.status} uploading attachments: ${detail}`);
  }
  const uploaded = await response.json();
  return Array.isArray(uploaded) ? uploaded : [];
}

export async function mediaIdFor(config, attachmentId) {
  if (config.api === '2') return '';
  try {
    const response = await fetch(`${apiBase(config)}/attachment/content/${encodeURIComponent(attachmentId)}`, {
      headers: { authorization: config.authorization },
      redirect: 'manual',
    });
    const location = response.headers.get('location') ?? response.url ?? '';
    const match = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(location);
    return match ? match[0] : '';
  } catch {
    return '';
  }
}

/**
 * Fetch attachments into `docs/jira/<KEY>/` strictly confined within tenant sandbox.
 */
export async function downloadAttachments(config, issue, sandbox, key) {
  if (!sandbox || typeof sandbox.resolve !== 'function') {
    throw new Error('Tenant sandbox is required to download attachments.');
  }
  const attachments = issue.fields?.attachment ?? [];
  if (attachments.length === 0) return { dir: '', files: [], skipped: [] };
  const safeKey = basename(String(key));
  const dir = sandbox.resolve(join('docs', 'jira', safeKey), { mustExist: false, allowRoot: false });
  mkdirSync(dir, { recursive: true });
  const files = [];
  const skipped = [];
  for (const attachment of attachments) {
    const name = basename(attachment.filename ?? `attachment-${attachment.id}`);
    if (Number(attachment.size) > MAX_BYTES) {
      skipped.push(`${name} (>10 MB)`);
      continue;
    }
    const content = String(attachment.content ?? '');
    const url = /^https?:/i.test(content) ? content : `${config.site}${content}`;
    try {
      const response = await fetch(url, { headers: { authorization: config.authorization } });
      if (!response.ok) {
        skipped.push(`${name} (HTTP ${response.status})`);
        continue;
      }
      const target = sandbox.resolve(join('docs', 'jira', safeKey, `${attachment.id}-${name}`), {
        mustExist: false,
        allowRoot: false,
      });
      writeFileSync(target, Buffer.from(await response.arrayBuffer()));
      files.push({ name, path: sandbox.toRelative(target) });
    } catch (error) {
      skipped.push(`${name} (${redactJiraSecrets(error?.message ?? error, config)})`);
    }
  }
  return { dir: sandbox.toRelative(dir), files, skipped };
}
