import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { GiteaClient, insecureTransportWarning, normalizeBaseUrl } from './core/gitea-client.js';
import { apiCacheFile, clientRuntimeKey, PersistentApiCache } from './core/api-cache.js';
import { appendAuditEntry, setAuditFile } from './core/audit-store.js';
import { detectFlavor } from './core/forgejo-detect.js';
import { lintIssue } from './core/issue-lint.js';
import { checkMergeReadiness } from './core/merge-gate.js';
import { analyzeCiLog, maskSecrets } from './core/ci-explainer.js';
import { verifySignature } from './core/webhook-signature.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function validateOwnerRepo(owner, repo) {
  const o = String(owner ?? '').trim();
  const r = String(repo ?? '').trim();
  if (!o || !r || o === '.' || o === '..' || r === '.' || r === '..' || o.includes('..') || r.includes('..') || !SAFE_SEGMENT.test(o) || !SAFE_SEGMENT.test(r)) {
    const err = new Error(`Invalid Gitea owner/repo: "${o}/${r}".`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  return { owner: o, repo: r };
}

function buildClient(args = {}, dataDir) {
  const baseUrl = normalizeBaseUrl(args.base_url ?? process.env.GITEA_BASE_URL ?? '');
  const token = String(args.token ?? process.env.GITEA_TOKEN ?? '').trim();
  if (!baseUrl) {
    const err = new Error('GITEA_BASE_URL (or base_url) is required.');
    err.code = 'E_NOT_CONFIGURED';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    const err = new Error('Invalid Gitea base_url.');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const err = new Error('Gitea base_url must use https:// or http://.');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  const cacheDir = path.join(dataDir, 'api-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  process.env.SSP_GITEA_API_CACHE = cacheDir;
  const ns = clientRuntimeKey({ baseUrl, token, timeoutMs: 15000 });
  const cacheFile = apiCacheFile(ns);
  const persistentCache = new PersistentApiCache({ file: cacheFile, saveDelayMs: 0 });
  const transportWarning = insecureTransportWarning(baseUrl) || null;

  const client = new GiteaClient({
    baseUrl,
    token,
    timeoutMs: 15000,
    retries: 2,
    retryDelayMs: 25,
    persistentCache,
  });

  return { client, persistentCache, transportWarning, cacheFile };
}

async function handleRepoInspect(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      forge: 'unknown',
      transport_warning: null,
      data: {
        ready: true,
        supported_actions: ['version', 'repo_info', 'list_prs', 'get_pr_diff', 'list_issues', 'list_releases', 'audit_branch_security'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const { client, persistentCache, transportWarning } = buildClient(args, ctx.dataDir);

  let data;
  let forge = 'gitea';
  if (action === 'version') {
    const det = await detectFlavor({}, { client });
    forge = det.data?.flavor || 'unknown';
    data = det.data;
  } else {
    const { owner, repo } = validateOwnerRepo(args.owner, args.repo);
    const limit = Number.isInteger(args.limit) ? args.limit : 20;
    const state = args.state || 'open';

    let res;
    if (action === 'repo_info') {
      res = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    } else if (action === 'list_prs') {
      res = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, { query: { state, limit } });
    } else if (action === 'get_pr_diff') {
      if (!Number.isInteger(args.pr_number) || args.pr_number < 1) {
        const err = new Error('pr_number must be a positive integer.');
        err.code = 'E_INVALID_INPUT';
        throw err;
      }
      res = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${args.pr_number}.diff`, { accept: 'text/plain' });
    } else if (action === 'list_issues') {
      res = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, { query: { state, limit } });
    } else if (action === 'list_releases') {
      res = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`, { query: { limit } });
    } else if (action === 'audit_branch_security') {
      res = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branch_protections`);
    } else {
      const err = new Error(`Unsupported action: ${action}`);
      err.code = 'E_INVALID_INPUT';
      throw err;
    }

    if (!res?.ok) {
      const err = new Error(res?.error || `Gitea API error (HTTP ${res?.status ?? 0})`);
      err.code = res?.status === 401 ? 'E_UNAUTHORIZED' : 'E_GITEA_API';
      err.status = res?.status ?? 0;
      throw err;
    }
    data = res.data;
  }

  try { persistentCache.flush?.(); } catch {}
  const scan = sanitizeUntrustedText(typeof data === 'string' ? data : JSON.stringify(data ?? ''), {
    field: `gitea.${action}`,
    maxLength: 32768,
  });

  return {
    ok: true,
    action,
    forge,
    transport_warning: transportWarning,
    data,
    prompt_injection_flags: scan.flags,
  };
}

async function handleIssuePrAction(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      audit_recorded: false,
      result: {
        ready: true,
        supported_actions: ['create_issue', 'lint_issue', 'review_pr', 'evaluate_merge_gate', 'analyze_ci_log', 'verify_webhook_signature'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const auditPath = path.join(ctx.dataDir, 'hub-audit.jsonl');
  setAuditFile(auditPath);

  if (action === 'lint_issue') {
    const lintRes = lintIssue({ title: String(args.title ?? ''), body: String(args.body ?? '') });
    return {
      ok: true,
      action,
      audit_recorded: false,
      result: lintRes,
      prompt_injection_flags: sanitizeUntrustedText(`${args.title || ''}\n${args.body || ''}`, { field: 'gitea.lint_issue' }).flags,
    };
  }

  if (action === 'analyze_ci_log') {
    const masked = maskSecrets(String(args.ci_log ?? ''));
    const analysis = analyzeCiLog(masked);
    return {
      ok: true,
      action,
      audit_recorded: false,
      result: { ...analysis, masked_excerpt: masked.slice(0, 1000) },
      prompt_injection_flags: sanitizeUntrustedText(masked, { field: 'gitea.ci_log' }).flags,
    };
  }

  if (action === 'verify_webhook_signature') {
    const secret = String(args.webhook_secret ?? process.env.GITEA_WEBHOOK_SECRET ?? '');
    const valid = verifySignature(secret, String(args.webhook_payload ?? ''), String(args.webhook_signature ?? ''));
    return {
      ok: true,
      action,
      audit_recorded: false,
      result: { valid },
      prompt_injection_flags: [],
    };
  }

  const { owner, repo } = validateOwnerRepo(args.owner, args.repo);
  const { client } = buildClient(args, ctx.dataDir);

  if (action === 'create_issue') {
    const title = String(args.title ?? '').trim();
    if (!title) {
      const err = new Error('title is required for create_issue.');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    const res = await client.request('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, {
      body: { title, body: String(args.body ?? '') },
    });
    if (!res?.ok) {
      const err = new Error(res?.error || `Gitea API error (HTTP ${res?.status ?? 0})`);
      err.code = res?.status === 401 ? 'E_UNAUTHORIZED' : 'E_GITEA_API';
      throw err;
    }
    appendAuditEntry({ action: 'create_issue', owner, repo, issue_number: res.data?.number ?? null });
    const scan = sanitizeUntrustedText(JSON.stringify(res.data ?? ''), { field: 'gitea.create_issue' });
    return {
      ok: true,
      action,
      audit_recorded: true,
      result: res.data,
      prompt_injection_flags: scan.flags,
    };
  }

  if (action === 'review_pr') {
    if (!Number.isInteger(args.pr_number) || args.pr_number < 1) {
      const err = new Error('pr_number must be a positive integer.');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    const res = await client.request(
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${args.pr_number}/reviews`,
      { body: { body: String(args.body ?? ''), event: 'COMMENT' } }
    );
    if (!res?.ok) {
      const err = new Error(res?.error || `Gitea API error (HTTP ${res?.status ?? 0})`);
      err.code = 'E_GITEA_API';
      throw err;
    }
    appendAuditEntry({ action: 'review_pr', owner, repo, pr_number: args.pr_number });
    return { ok: true, action, audit_recorded: true, result: res.data, prompt_injection_flags: [] };
  }

  if (action === 'evaluate_merge_gate') {
    if (!Number.isInteger(args.pr_number) || args.pr_number < 1) {
      const err = new Error('pr_number must be a positive integer.');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    const gate = await checkMergeReadiness({ owner, repo, number: args.pr_number }, { client });
    return { ok: true, action, audit_recorded: false, result: gate, prompt_injection_flags: [] };
  }

  const err = new Error(`Unsupported action: ${action}`);
  err.code = 'E_INVALID_INPUT';
  throw err;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [inspectSpec, actionSpec] = manifest.tools;
  return [
    {
      name: inspectSpec.name,
      description: inspectSpec.description,
      inputSchema: inspectSpec.input_schema,
      handler: (args, ctx) => handleRepoInspect(args, ctx),
    },
    {
      name: actionSpec.name,
      description: actionSpec.description,
      inputSchema: actionSpec.input_schema,
      handler: (args, ctx) => handleIssuePrAction(args, ctx),
    },
  ];
}
