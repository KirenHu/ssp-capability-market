import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

function scanObjectForPromptInjection(obj) {
  const res = sanitizeUntrustedText(typeof obj === 'string' ? obj : JSON.stringify(obj ?? ''));
  return res.flags || [];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
export const STANDALONE_CLI = path.join(PKG_ROOT, 'src', 'core', 'lib', 'standalone-cli.js');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function normalizeLines(text) {
  const norm = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (norm === '') return [];
  return norm.split('\n');
}

/** Deterministic Myers/LCS line diff supporting UTF-8 CJK/German ABAP sources and CRLF/LF normalization. */
export function computeAbapLineDiff(beforeText, afterText) {
  const a = normalizeLines(beforeText);
  const b = normalizeLines(afterText);
  const m = a.length;
  const n = b.length;

  // Trim common prefix/suffix for O(1) identical/large files
  let start = 0;
  while (start < m && start < n && a[start] === b[start]) start += 1;
  let endA = m;
  let endB = n;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ma = midA.length;
  const nb = midB.length;

  // DP LCS on changed slice
  const dp = Array.from({ length: ma + 1 }, () => new Int32Array(nb + 1));
  for (let i = ma - 1; i >= 0; i -= 1) {
    for (let j = nb - 1; j >= 0; j -= 1) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const lines = [];
  for (let k = 0; k < start; k += 1) lines.push({ op: ' ', text: a[k] });
  let i = 0;
  let j = 0;
  while (i < ma && j < nb) {
    if (midA[i] === midB[j]) {
      lines.push({ op: ' ', text: midA[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ op: '-', text: midA[i] });
      i += 1;
    } else {
      lines.push({ op: '+', text: midB[j] });
      j += 1;
    }
  }
  while (i < ma) lines.push({ op: '-', text: midA[i++] });
  while (j < nb) lines.push({ op: '+', text: midB[j++] });
  for (let k = endA; k < m; k += 1) lines.push({ op: ' ', text: a[k] });

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  const patchLines = [];
  for (const l of lines) {
    if (l.op === '+') added += 1;
    else if (l.op === '-') removed += 1;
    else unchanged += 1;
    patchLines.push(`${l.op}${l.text}`);
  }

  return {
    identical: added === 0 && removed === 0,
    added_lines: added,
    removed_lines: removed,
    unchanged_lines: unchanged,
    unified_patch: patchLines.join('\n'),
  };
}

function validateAdtBaseUrl(rawUrl) {
  const s = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('base_url (or env SAP_ADT_BASE_URL) is required');
  const parsed = new URL(s);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`Rejected SAP ADT URL (https:// or loopback http://127.0.0.1 required): ${s}`);
  }
  return parsed.origin;
}

function scrubSecret(text, secret) {
  if (!secret) return String(text ?? '');
  return String(text ?? '').split(secret).join('[REDACTED]');
}

async function adtFetch(baseUrl, relPath, sapClient) {
  const origin = validateAdtBaseUrl(baseUrl);
  const user = process.env.SAP_USERNAME || '';
  const pass = process.env.SAP_PASSWORD || '';
  const url = new URL(relPath, origin);
  if (sapClient) url.searchParams.set('sap-client', String(sapClient));
  const headers = { Accept: 'application/xml, text/plain, */*' };
  if (user || pass) {
    headers.Authorization = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  }
  let res;
  try {
    res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    const e = new Error(scrubSecret(`SAP ADT network error: ${err.message}`, pass));
    e.code = 'E_ADT_NETWORK';
    throw e;
  }
  const text = await res.text();
  if (!res.ok) {
    const e = new Error(scrubSecret(`SAP ADT HTTP ${res.status}: ${text.slice(0, 200)}`, pass));
    e.code = `E_ADT_${res.status}`;
    e.status = res.status;
    throw e;
  }
  return { status: res.status, contentType: res.headers.get('content-type') || '', text };
}

function parseXmlTagAttr(xml, tag, attr) {
  const re = new RegExp(`<(?:\\w+:)?${tag}\\b([^>]*)(?:/>|>)`, 'gi');
  const out = [];
  for (const m of xml.matchAll(re)) {
    const am = new RegExp(`${attr}=["']([^"']*)["']`, 'i').exec(m[1]);
    if (am) out.push(am[1]);
  }
  return out;
}

function assertWellFormedXml(xml) {
  const trimmed = String(xml || '').trim();
  if (!trimmed.startsWith('<')) {
    const e = new Error('Malformed SAP ADT XML response: missing opening tag');
    e.code = 'E_MALFORMED_XML';
    throw e;
  }
  const openRoot = /^<(?:\?xml[\s\S]*?\?>\s*)?<([A-Za-z_][\w:.-]*)[\s>]/.exec(trimmed);
  if (!openRoot) {
    const e = new Error('Malformed SAP ADT XML response: invalid root element');
    e.code = 'E_MALFORMED_XML';
    throw e;
  }
  const rootName = openRoot[1];
  const selfClosed = new RegExp(`<${rootName}\\b[^>]*/>\\s*$`).test(trimmed);
  const closedRoot = trimmed.endsWith(`</${rootName}>`);
  if (!selfClosed && !closedRoot) {
    const e = new Error(`Malformed/truncated SAP ADT XML response: unclosed root <${rootName}>`);
    e.code = 'E_MALFORMED_XML';
    throw e;
  }
}

export function runStandaloneCliHeadless(args, dataDir) {
  const res = spawnSync('node', [STANDALONE_CLI, ...args, '--home', dataDir, '--no-open'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      HOME: dataDir,
      SAP_LENS_HOME: dataDir,
      SSP_DATA_DIR: dataDir,
      SAP_LENS_SILENT: '1',
    },
  });
  return {
    exit_code: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const def = manifest.tools[0];

  return [
    {
      name: def.name,
      description: def.description,
      inputSchema: def.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.home_dir === 'string' && input.home_dir.length > 0) {
          sandbox.resolve(input.home_dir, { mustExist: false, allowRoot: true });
        }

        const action = input.action || 'list_configs';

        if (action === 'list_configs') {
          const ver = runStandaloneCliHeadless(['--version'], dataDir);
          const serversFile = path.join(dataDir, 'servers.json');
          let servers = [];
          if (fs.existsSync(serversFile)) {
            const parsed = JSON.parse(fs.readFileSync(serversFile, 'utf8'));
            servers = Array.isArray(parsed.servers) ? parsed.servers : [];
          }
          return {
            ok: true,
            action,
            data: {
              cli_version: ver.stdout || manifest.upstream_version,
              home_dir: dataDir,
              configured_servers: servers,
              adt_env_configured: Boolean(process.env.SAP_ADT_BASE_URL),
            },
          };
        }

        if (action === 'diff_abap_sources') {
          const diff = computeAbapLineDiff(input.before_source ?? '', input.after_source ?? '');
          return { ok: true, action, data: diff };
        }

        const baseUrl = input.base_url || process.env.SAP_ADT_BASE_URL || '';
        const sapClient = input.sap_client || process.env.SAP_CLIENT || '100';

        if (action === 'adt_search') {
          const q = encodeURIComponent(String(input.object_name || '*'));
          const resp = await adtFetch(baseUrl, `/sap/bc/adt/repository/informationsystem/search?operation=quickSearch&query=${q}`, sapClient);
          assertWellFormedXml(resp.text);
          const names = parseXmlTagAttr(resp.text, 'objectReference', 'adtcore:name');
          const data = { query: input.object_name || '*', count: names.length, objects: names };
          const pi = scanObjectForPromptInjection(data);
          return { ok: true, action, data, ...(pi.length > 0 ? { security_warnings: pi } : {}) };
        }

        if (action === 'adt_fetch_source') {
          if (!input.object_name) throw new Error('object_name is required');
          if (/[\/\\]|\.\./.test(String(input.object_name))) {
            throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid SAP object_name: ${input.object_name}`);
          }
          const resp = await adtFetch(
            baseUrl,
            `/sap/bc/adt/programs/programs/${encodeURIComponent(String(input.object_name))}/source/main`,
            sapClient
          );
          const data = { object_name: String(input.object_name), source: resp.text, lines: normalizeLines(resp.text).length };
          return { ok: true, action, data };
        }

        if (action === 'adt_transport_inspect') {
          if (!input.transport_id) throw new Error('transport_id is required');
          if (!/^[A-Za-z0-9_-]{4,30}$/.test(String(input.transport_id))) {
            throw new Error(`Invalid transport_id: ${input.transport_id}`);
          }
          const resp = await adtFetch(
            baseUrl,
            `/sap/bc/adt/cts/transportrequests/${encodeURIComponent(String(input.transport_id))}`,
            sapClient
          );
          assertWellFormedXml(resp.text);
          const objects = parseXmlTagAttr(resp.text, 'abap_object', 'tm:name');
          const data = { transport_id: String(input.transport_id), object_count: objects.length, objects };
          return { ok: true, action, data };
        }

        throw new Error(`Unsupported SAP ABAP action: ${action}`);
      },
    },
  ];
}
