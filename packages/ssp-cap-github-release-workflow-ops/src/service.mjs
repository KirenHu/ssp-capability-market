import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { createGitHubClient, DEFAULT_BASE_URL, GitHubError } from './core/github.js';
import { tokenFingerprint } from './core/auth.js';
import { auditTokenScopes } from './core/token-audit.js';
import { getPull, listPulls, normalizePull } from './core/tools/pulls.js';
import { createIssue, listIssues } from './core/tools/issues.js';
import { listRuns } from './core/tools/actions.js';
import { listReleases } from './core/tools/releases.js';
import { listDeployments } from './core/tools/deployments.js';
import { listVariables } from './core/tools/repo-settings.js';
import { generateChangelog } from './core/tools/changelog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function validateOwnerRepo(owner, repo) {
  const o = String(owner ?? '').trim();
  const r = String(repo ?? '').trim();
  if (!o || !r || o.includes('..') || r.includes('..') || !SAFE_SEGMENT.test(o) || !SAFE_SEGMENT.test(r)) {
    const err = new Error(`Invalid GitHub owner/repo: "${o}/${r}".`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  return { owner: o, repo: r };
}

function appendAudit(dataDir, entry) {
  if (!dataDir) return;
  const auditPath = path.join(dataDir, 'github-ops-audit.jsonl');
  const record = { at: new Date().toISOString(), ...entry };
  fs.appendFileSync(auditPath, JSON.stringify(record) + '\n', 'utf8');
}

function buildClient(args = {}) {
  const token = String(args.token ?? process.env.GITHUB_TOKEN ?? '').trim();
  if (!token) {
    const err = new Error('GITHUB_TOKEN is required.');
    err.code = 'E_AUTH_REQUIRED';
    throw err;
  }
  const baseUrl = String(args.api_base_url ?? process.env.GITHUB_API_BASE_URL ?? DEFAULT_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    const err = new Error('Invalid api_base_url.');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const err = new Error('api_base_url must use https:// or http://.');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }
  const cleanBase = parsed.toString().replace(/\/+$/, '');
  const client = createGitHubClient({
    token,
    baseUrl: cleanBase,
    graphqlUrl: `${cleanBase}/graphql`,
    retryBaseMs: 25,
    maxRetryDelayMs: 200,
  });
  return { client, tokenFp: tokenFingerprint(token) };
}

async function handlePrAndIssueOps(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      rate_limit: null,
      data: {
        ready: true,
        supported_actions: ['list_pulls', 'get_pull', 'list_issues', 'create_issue', 'audit_token'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const { owner, repo } = validateOwnerRepo(args.owner, args.repo);
  const { client, tokenFp } = buildClient(args);

  let data;
  let rateLimit = null;
  if (action === 'list_pulls') {
    const res = await client.get(`/repos/${owner}/${repo}/pulls`, { query: { state: args.state || 'open' } });
    rateLimit = res.rateLimit || null;
    data = Array.isArray(res.data) ? res.data.map(normalizePull) : [];
  } else if (action === 'get_pull') {
    if (!Number.isInteger(args.pull_number) || args.pull_number < 1) {
      const err = new Error('pull_number must be a positive integer.');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    const res = await client.get(`/repos/${owner}/${repo}/pulls/${args.pull_number}`);
    rateLimit = res.rateLimit || null;
    data = normalizePull(res.data);
  } else if (action === 'list_issues') {
    data = await listIssues(client, { owner, repo, state: args.state || 'open' });
  } else if (action === 'create_issue') {
    if (!args.title || !String(args.title).trim()) {
      const err = new Error('title is required for create_issue.');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    data = await createIssue(client, { owner, repo, title: String(args.title), body: String(args.body ?? '') });
  } else if (action === 'audit_token') {
    const userRes = await client.get('/user');
    rateLimit = userRes.rateLimit || null;
    const scopes = client.lastScopes();
    data = {
      login: userRes.data?.login || null,
      token_fingerprint: tokenFp,
      scopes,
      audit: auditTokenScopes(scopes),
    };
  } else {
    const err = new Error(`Unsupported action: ${action}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  appendAudit(ctx.dataDir, { tool: 'github_pr_and_issue_ops', action, owner, repo, token_fp: tokenFp });
  const scan = sanitizeUntrustedText(JSON.stringify(data ?? ''), { field: `github.${action}`, maxLength: 32768 });

  return {
    ok: true,
    action,
    rate_limit: rateLimit,
    data,
    prompt_injection_flags: scan.flags,
  };
}

async function handleReleaseAndActionsOps(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      data: {
        ready: true,
        supported_actions: ['list_workflow_runs', 'list_releases', 'list_deployments', 'list_variables', 'generate_changelog'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const { owner, repo } = validateOwnerRepo(args.owner, args.repo);
  const { client, tokenFp } = buildClient(args);
  const limit = Number.isInteger(args.limit) ? args.limit : 20;

  let data;
  if (action === 'list_workflow_runs') {
    data = await listRuns(client, { owner, repo, perPage: limit });
  } else if (action === 'list_releases') {
    data = await listReleases(client, { owner, repo, perPage: limit });
  } else if (action === 'list_deployments') {
    data = await listDeployments(client, { owner, repo, perPage: limit });
  } else if (action === 'list_variables') {
    data = await listVariables(client, { owner, repo });
  } else if (action === 'generate_changelog') {
    data = await generateChangelog(client, { owner, repo });
  } else {
    const err = new Error(`Unsupported action: ${action}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  appendAudit(ctx.dataDir, { tool: 'github_release_and_actions_ops', action, owner, repo, token_fp: tokenFp });
  const scan = sanitizeUntrustedText(JSON.stringify(data ?? ''), { field: `github.${action}`, maxLength: 32768 });

  return {
    ok: true,
    action,
    data,
    prompt_injection_flags: scan.flags,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [prIssueSpec, relActionsSpec] = manifest.tools;
  return [
    {
      name: prIssueSpec.name,
      description: prIssueSpec.description,
      inputSchema: prIssueSpec.input_schema,
      handler: (args, ctx) => handlePrAndIssueOps(args, ctx),
    },
    {
      name: relActionsSpec.name,
      description: relActionsSpec.description,
      inputSchema: relActionsSpec.input_schema,
      handler: (args, ctx) => handleReleaseAndActionsOps(args, ctx),
    },
  ];
}

export { GitHubError };
