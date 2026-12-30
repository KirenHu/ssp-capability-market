import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { GitLabClient } from './core/gitlab-client.js';
import { StateStore } from './core/state-store.js';
import { FlowError, flowError, redactUrl, stripAnsi } from './core/util.js';
import { getStatus } from './core/git-ops.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateProjectId(projectId) {
  const raw = String(projectId ?? '').trim();
  if (!raw) throw flowError('E_INVALID_INPUT', 'project_id is required.', { status: 400 });
  if (raw.includes('..') || raw.includes('\\') || raw.includes('\0') || /^\/|\s/.test(raw)) {
    throw flowError('E_INVALID_INPUT', `Invalid GitLab project_id: ${raw}`, { status: 400 });
  }
  return raw;
}

function buildClient(args = {}) {
  const baseUrl = String(args.base_url ?? process.env.GITLAB_BASE_URL ?? '').trim();
  const token = String(args.token ?? process.env.GITLAB_TOKEN ?? '').trim();
  if (!baseUrl) {
    throw flowError('not-configured', 'GITLAB_BASE_URL (or base_url) is required.', { status: 400 });
  }
  if (!token) {
    throw flowError('not-configured', 'GITLAB_TOKEN is required.', { status: 401 });
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw flowError('invalid-url', `Invalid GitLab base_url: ${redactUrl(baseUrl)}`, { status: 400 });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw flowError('invalid-url', 'GitLab base_url must use http:// or https://.', { status: 400 });
  }
  return new GitLabClient({ baseUrl: parsed.toString(), auth: { mode: 'token', token } });
}

async function handleGitlabMrAndPipeline(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      data: {
        ready: true,
        supported_actions: ['get_project', 'list_mrs', 'create_mr', 'get_pipeline', 'list_pipeline_jobs', 'get_job_trace'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const projectId = validateProjectId(args.project_id);
  const client = buildClient(args);
  const stateDir = path.join(ctx.dataDir, 'gitlab-state');
  fs.mkdirSync(stateDir, { recursive: true });
  const store = new StateStore(stateDir);

  let data;
  if (action === 'get_project') {
    data = await client.getProject(projectId);
  } else if (action === 'list_mrs') {
    data = await client.listMergeRequests(projectId);
  } else if (action === 'create_mr') {
    const sourceBranch = String(args.source_branch ?? '').trim();
    const targetBranch = String(args.target_branch ?? 'main').trim();
    const title = String(args.title ?? '').trim();
    if (!sourceBranch || !title) {
      throw flowError('E_INVALID_INPUT', 'source_branch and title are required for create_mr.', { status: 400 });
    }
    data = await client.createMergeRequest(projectId, { sourceBranch, targetBranch, title });
  } else if (action === 'get_pipeline') {
    if (!Number.isInteger(args.pipeline_id) || args.pipeline_id < 1) {
      throw flowError('E_INVALID_INPUT', 'pipeline_id must be a positive integer.', { status: 400 });
    }
    data = await client.getPipeline(projectId, args.pipeline_id);
  } else if (action === 'list_pipeline_jobs') {
    if (!Number.isInteger(args.pipeline_id) || args.pipeline_id < 1) {
      throw flowError('E_INVALID_INPUT', 'pipeline_id must be a positive integer.', { status: 400 });
    }
    data = await client.getPipelineJobs(projectId, args.pipeline_id);
  } else if (action === 'get_job_trace') {
    if (!Number.isInteger(args.job_id) || args.job_id < 1) {
      throw flowError('E_INVALID_INPUT', 'job_id must be a positive integer.', { status: 400 });
    }
    const trace = await client.getJobTrace(projectId, args.job_id);
    data = {
      ...trace,
      text: stripAnsi(trace.text),
    };
  } else {
    throw flowError('E_INVALID_INPUT', `Unsupported GitLab action: ${action}`, { status: 400 });
  }

  // Persist lightweight run summary strictly inside --data/gitlab-state
  try {
    store.saveRun({
      id: `gitlab-${Date.now().toString(36)}`,
      action,
      project_id: projectId,
      at: new Date().toISOString(),
    });
  } catch {}

  const scanText = typeof data === 'string' ? data : JSON.stringify(data ?? '');
  const scan = sanitizeUntrustedText(scanText, { field: `gitlab.${action}`, maxLength: 32768 });

  return {
    ok: true,
    action,
    data,
    prompt_injection_flags: scan.flags,
  };
}

async function handleLocalGitStatus(args = {}, ctx = {}) {
  const relPath = String(args.repo_path ?? '.').trim() || '.';
  const absPath = ctx.sandbox.resolve(relPath, { mustExist: false, allowRoot: true });
  if (!fs.existsSync(absPath)) {
    throw flowError('E_NOT_FOUND', `Repository path does not exist inside --data: ${relPath}`, { status: 404 });
  }
  ctx.sandbox.assertNoSymlinkEscape(absPath);

  const hasGitDir = fs.existsSync(path.join(absPath, '.git'));
  const gitCheck = spawnSync('git', ['--version'], { encoding: 'utf8' });
  const gitAvailable = gitCheck.status === 0;

  if (!hasGitDir) {
    return {
      ok: true,
      repo_path: ctx.sandbox.toRelative(absPath),
      status: {
        is_git_repo: false,
        git_available: gitAvailable,
        message: 'Directory inside --data is not initialized as a git repository.',
      },
    };
  }

  if (!gitAvailable) {
    return {
      ok: true,
      repo_path: ctx.sandbox.toRelative(absPath),
      status: {
        is_git_repo: true,
        git_available: false,
        code: 'E_GIT_UNAVAILABLE',
        message: 'System git binary is unavailable in this runtime environment.',
      },
    };
  }

  const gitStatus = await getStatus(absPath);
  return {
    ok: true,
    repo_path: ctx.sandbox.toRelative(absPath),
    status: {
      is_git_repo: true,
      git_available: true,
      ...gitStatus,
    },
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [mrPipeSpec, gitStatusSpec] = manifest.tools;
  return [
    {
      name: mrPipeSpec.name,
      description: mrPipeSpec.description,
      inputSchema: mrPipeSpec.input_schema,
      handler: (args, ctx) => handleGitlabMrAndPipeline(args, ctx),
    },
    {
      name: gitStatusSpec.name,
      description: gitStatusSpec.description,
      inputSchema: gitStatusSpec.input_schema,
      handler: (args, ctx) => handleLocalGitStatus(args, ctx),
    },
  ];
}

export { FlowError };
