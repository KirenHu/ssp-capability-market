import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { scanProject } from './core/scan.js';
import { generateOpenApi } from './core/openapi.js';
import { validateOpenApi } from './core/openapi-validate.js';
import { ApifoxError, createApifoxClient, DEFAULT_BASE_URL } from './core/apifox-client.js';
import { createBaseline, withBaseline } from './core/baseline.js';
import { fingerprintEndpoint } from './core/fingerprint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function getStorageHome(dataDir) {
  const storeHome = path.join(dataDir, '.ssp-apifox-store');
  fs.mkdirSync(storeHome, { recursive: true });
  return storeHome;
}

async function runExtract(args = {}, ctx = {}) {
  const relDir = String(args.project_dir ?? '.').trim() || '.';
  const projectRoot = ctx.sandbox.resolve(relDir, { mustExist: true, allowRoot: true });
  const storageHome = getStorageHome(ctx.dataDir);
  // Keep storageHome strictly outside projectRoot (respecting incremental/store.js self-containment guard)
  const relToProject = path.relative(projectRoot, storageHome);
  const storeIsInsideProject = relToProject === '' || (!relToProject.startsWith('..') && !path.isAbsolute(relToProject));
  const useIncremental = args.incremental === true && !storeIsInsideProject;

  const scanRes = await scanProject({
    workspace: ctx.dataDir,
    root: ctx.sandbox.toRelative(projectRoot),
    adapter: 'auto',
    include: Array.isArray(args.include) ? args.include : undefined,
    exclude: Array.isArray(args.exclude) ? args.exclude : undefined,
    withProjectTitle: true,
    incremental: useIncremental ? true : undefined,
    storageHome: useIncremental ? storageHome : undefined,
  });

  const endpoints = Array.isArray(scanRes.endpoints) ? scanRes.endpoints : [];
  const generated = generateOpenApi(endpoints, {
    title: scanRes.projectTitle || path.basename(projectRoot) || 'PHP API',
    version: '1.0.0',
  });
  const doc = generated?.document ?? generated;
  const validation = validateOpenApi(doc);
  const fingerprints = endpoints.map((ep) => ({
    id: ep.id,
    method: ep.method,
    path: ep.path,
    fingerprint: fingerprintEndpoint(ep),
  }));

  return {
    projectRoot,
    storageHome,
    scanRes,
    endpoints,
    doc,
    validation,
    fingerprints,
  };
}

async function handlePhpOpenApiExtract(args = {}, ctx = {}) {
  const { scanRes, endpoints, doc, validation, fingerprints } = await runExtract(args, ctx);
  const scanFlags = sanitizeUntrustedText(JSON.stringify(doc), { field: 'php_openapi', maxLength: 32768 }).flags;
  const validationErrors = Array.isArray(validation?.errors) ? validation.errors : [];
  const openapiValid = validation?.valid === true || validationErrors.length === 0;

  return {
    ok: true,
    framework: scanRes.framework ?? null,
    endpoint_count: endpoints.length,
    openapi_valid: openapiValid,
    validation_errors: validationErrors,
    diagnostics: Array.isArray(scanRes.diagnostics) ? scanRes.diagnostics : [],
    fingerprints,
    openapi: doc,
    prompt_injection_flags: scanFlags,
  };
}

async function handleApifoxSync(args = {}, ctx = {}) {
  const token = String(args.token ?? process.env.APIFOX_ACCESS_TOKEN ?? '').trim();
  if (!token) {
    throw new ApifoxError('AUTH_FAILED', 'APIFOX_ACCESS_TOKEN is required.');
  }
  const projectIdNum = Number(args.apifox_project_id);
  if (!Number.isSafeInteger(projectIdNum) || projectIdNum <= 0) {
    const err = new Error(`Invalid apifox_project_id: "${args.apifox_project_id}". Expected a positive integer.`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  const baseUrl = String(args.base_url ?? process.env.APIFOX_BASE_URL ?? DEFAULT_BASE_URL).trim();
  const overwrite = args.overwrite_behavior === 'OVERWRITE_EXISTING' ? 'OVERWRITE_EXISTING' : 'AUTO_MERGE';

  const { projectRoot, storageHome, scanRes, endpoints, doc, validation } = await runExtract(args, ctx);
  const validationErrors = Array.isArray(validation?.errors) ? validation.errors : [];
  if (validation?.valid === false || validationErrors.length > 0) {
    throw new ApifoxError('INVALID_DOCUMENT', `OpenAPI validation failed with ${validationErrors.length} error(s).`, {
      details: validationErrors.slice(0, 10),
    });
  }

  const client = createApifoxClient({ baseUrl, token });
  const importRes = await client.importOpenApi({
    projectId: projectIdNum,
    document: doc,
    options: {
      endpointOverwriteBehavior: overwrite,
      schemaOverwriteBehavior: overwrite,
      deleteUnmatchedResources: false,
    },
  });

  // Update SQLite baseline inside --data/.ssp-apifox-store/apifox-state/state.sqlite
  let baselineUpdated = false;
  try {
    const key = 'ssp_' + createHash('sha256').update(`${projectRoot}:${projectIdNum}`).digest('hex').slice(0, 24);
    const identity = {
      key,
      projectRoot,
      mode: 'path',
      projectId: String(projectIdNum),
    };
    await withBaseline(identity, { storageHome }, async ({ save }) => {
      const bl = createBaseline(identity, {
        adapter: scanRes.adapter ?? 'php',
        framework: scanRes.framework ?? 'php',
      });
      await save(bl);
    });
    baselineUpdated = true;
  } catch {
    baselineUpdated = false;
  }

  return {
    ok: true,
    counters: importRes.counters,
    errors: importRes.errors,
    valid: importRes.valid,
    baseline_updated: baselineUpdated,
    endpoint_count: endpoints.length,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [extractSpec, syncSpec] = manifest.tools;
  return [
    {
      name: extractSpec.name,
      description: extractSpec.description,
      inputSchema: extractSpec.input_schema,
      handler: (args, ctx) => handlePhpOpenApiExtract(args, ctx),
    },
    {
      name: syncSpec.name,
      description: syncSpec.description,
      inputSchema: syncSpec.input_schema,
      handler: (args, ctx) => handleApifoxSync(args, ctx),
    },
  ];
}
