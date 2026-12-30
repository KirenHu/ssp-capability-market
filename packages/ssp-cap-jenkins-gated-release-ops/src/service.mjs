import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  JenkinsClient,
  JenkinsError,
  normalizeBaseUrl,
  normalizeJobName,
  normalizeParameters,
} from './core/jenkins-client.js';
import { ACTIVITY_DOMAIN, JenkinsActivityStore } from './core/activity-store.js';
import { BINDINGS_DOMAIN, JenkinsBindingStore } from './core/binding-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

/**
 * File-backed domain storage adapter strictly confined to tenant --data.
 * Validates every write against the domain's vendored Zod table schema.
 */
function createFileDomain(filePath, domainDef) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let state = {};
  if (fs.existsSync(filePath)) {
    try {
      state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      state = {};
    }
  }

  function flush() {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  }

  return {
    table(tableName) {
      const schema = domainDef?.tables?.[tableName]?.valueSchema;
      if (!state[tableName] || typeof state[tableName] !== 'object') {
        state[tableName] = {};
      }
      return {
        get(key) {
          return Object.hasOwn(state[tableName], key) ? state[tableName][key] : undefined;
        },
        async put(key, value) {
          const validated = schema ? schema.parse(value) : value;
          state[tableName][key] = validated;
          flush();
        },
        async delete(key) {
          delete state[tableName][key];
          flush();
        },
        entries() {
          return Object.entries(state[tableName]);
        },
      };
    },
  };
}

function openStores(dataDir) {
  const activityDomain = createFileDomain(path.join(dataDir, 'jenkins-activity.json'), ACTIVITY_DOMAIN);
  const bindingsDomain = createFileDomain(path.join(dataDir, 'jenkins-bindings.json'), BINDINGS_DOMAIN);
  return {
    activityStore: new JenkinsActivityStore(activityDomain),
    bindingStore: new JenkinsBindingStore(bindingsDomain),
  };
}

function buildClient(args = {}) {
  const baseUrl = normalizeBaseUrl(String(args.base_url ?? process.env.JENKINS_BASE_URL ?? ''));
  const username = String(args.username ?? process.env.JENKINS_USERNAME ?? '').trim();
  const token = String(args.token ?? process.env.JENKINS_API_TOKEN ?? '').trim();
  if (!baseUrl) {
    throw new JenkinsError('JENKINS_NOT_CONFIGURED', 'JENKINS_BASE_URL (or base_url) is required.');
  }
  if (!username || !token) {
    throw new JenkinsError('JENKINS_AUTH_REQUIRED', 'JENKINS_USERNAME and JENKINS_API_TOKEN are required.');
  }
  return new JenkinsClient({ baseUrl, username, apiToken: token });
}

async function handleJobAndBuildInspect(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      data: {
        ready: true,
        supported_actions: ['list_jobs', 'get_job', 'get_build', 'console_log', 'list_activity'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  const { activityStore } = openStores(ctx.dataDir);

  if (action === 'list_activity') {
    const records = activityStore.allRecords();
    return {
      ok: true,
      action,
      data: { tracked_jobs: activityStore.trackedJobs(), records },
      prompt_injection_flags: [],
    };
  }

  const client = buildClient(args);
  let data;
  if (action === 'list_jobs') {
    data = await client.listJobs();
  } else if (action === 'get_job') {
    const job = normalizeJobName(args.job_name);
    data = await client.getJob(job);
    await activityStore.trackJob(job);
  } else if (action === 'get_build') {
    const job = normalizeJobName(args.job_name);
    data = await client.getBuild(job, args.build_number);
  } else if (action === 'console_log') {
    const job = normalizeJobName(args.job_name);
    data = await client.getProgressiveLog(job, args.build_number, { start: args.start_offset ?? 0 });
  } else {
    throw new JenkinsError('JENKINS_INVALID_ARGUMENT', `Unsupported inspect action: ${action}`);
  }

  const scan = sanitizeUntrustedText(typeof data === 'string' ? data : JSON.stringify(data ?? ''), {
    field: `jenkins.${action}`,
    maxLength: 32768,
  });

  return {
    ok: true,
    action,
    data,
    prompt_injection_flags: scan.flags,
  };
}

async function handleGatedBuildTrigger(args = {}, ctx = {}) {
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      crumb_used: false,
      result: { ready: true, approval_required: true, supported_actions: ['trigger_build', 'abort_build'] },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  if (!['trigger_build', 'abort_build'].includes(action)) {
    throw new JenkinsError('JENKINS_INVALID_ARGUMENT', `Unsupported gated action: ${action}`);
  }

  // Validate job_name & parameters BEFORE approval or network calls
  const job = normalizeJobName(args.job_name);
  const params = action === 'trigger_build' ? normalizeParameters(args.parameters ?? {}) : {};

  if (args.approved !== true) {
    throw new JenkinsError(
      'E_APPROVAL_REQUIRED',
      `Jenkins mutating action "${action}" on job "${job}" requires explicit approved=true.`
    );
  }

  const client = buildClient(args);
  const { activityStore } = openStores(ctx.dataDir);

  let result;
  if (action === 'trigger_build') {
    result = await client.triggerBuild(job, params);
    await activityStore.trackJob(job);
  } else {
    result = await client.abortBuild(job, args.build_number);
  }

  const scan = sanitizeUntrustedText(JSON.stringify(result ?? ''), { field: `jenkins.${action}` });
  return {
    ok: true,
    action,
    crumb_used: client.lastCrumbUsed === true,
    result,
    prompt_injection_flags: scan.flags,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [inspectSpec, triggerSpec] = manifest.tools;
  return [
    {
      name: inspectSpec.name,
      description: inspectSpec.description,
      inputSchema: inspectSpec.input_schema,
      handler: (args, ctx) => handleJobAndBuildInspect(args, ctx),
    },
    {
      name: triggerSpec.name,
      description: triggerSpec.description,
      inputSchema: triggerSpec.input_schema,
      handler: (args, ctx) => handleGatedBuildTrigger(args, ctx),
    },
  ];
}

export { JenkinsError, openStores };
