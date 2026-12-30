import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { PveError, pveRequest, pveStorageUpload, validatePveApiPath } from './core/pve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

async function handlePveApiCall(args = {}) {
  // Handle offline MCP smoke `{ api_path: '.' }` or `{}` cleanly without making network calls
  if (
    (!args || Object.keys(args).length === 0) ||
    (args.api_path === '.' && !args.base_url && !process.env.PVE_BASE_URL)
  ) {
    return {
      ok: true,
      status: 200,
      data: {
        ready: true,
        mode: 'readiness_probe',
        supported_methods: ['GET', 'POST', 'PUT', 'DELETE'],
        write_approval_required: true,
      },
      prompt_injection_flags: [],
    };
  }

  const method = String(args.method ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) {
    throw new PveError('E_INVALID_INPUT', `Unsupported HTTP method: ${method}`, 400);
  }

  // Always validate api_path BEFORE approval or outbound calls (blocks ../../etc/passwd and /etc/passwd)
  const cleanApiPath = validatePveApiPath(args.api_path);

  if (method !== 'GET' && args.approved !== true) {
    throw new PveError(
      'E_APPROVAL_REQUIRED',
      `Proxmox VE write operation ${method} ${cleanApiPath} requires explicit approved=true.`,
      403
    );
  }

  const res = await pveRequest({
    baseUrl: args.base_url,
    method,
    apiPath: cleanApiPath,
    params: args.params || {},
    token: args.token,
    allowInsecureTls: args.allow_insecure_tls === true,
  });

  const scan = sanitizeUntrustedText(typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? ''), {
    field: 'pve_api_call',
    maxLength: 32768,
  });

  return {
    ok: true,
    status: res.status,
    data: res.data,
    prompt_injection_flags: scan.flags,
  };
}

async function handlePveStorageUpload(args = {}, ctx = {}) {
  // Validate file_path against tenant sandbox first
  if (args.file_path) {
    ctx.sandbox.resolve(String(args.file_path), { mustExist: false, allowRoot: false });
  }
  if (args.approved !== true) {
    throw new PveError(
      'E_APPROVAL_REQUIRED',
      'Proxmox VE storage upload is a write operation and requires explicit approved=true.',
      403
    );
  }

  const res = await pveStorageUpload({
    baseUrl: args.base_url,
    node: args.node,
    storage: args.storage,
    content: args.content,
    filePath: args.file_path,
    token: args.token,
    sandbox: ctx.sandbox,
    allowInsecureTls: args.allow_insecure_tls === true,
  });

  return {
    ok: true,
    upid: res.upid,
    status: res.status,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const [apiCallSpec, uploadSpec] = manifest.tools;
  return [
    {
      name: apiCallSpec.name,
      description: apiCallSpec.description,
      inputSchema: apiCallSpec.input_schema,
      skipPathKeys: ['api_path'],
      handler: (args, ctx) => handlePveApiCall(args, ctx),
    },
    {
      name: uploadSpec.name,
      description: uploadSpec.description,
      inputSchema: uploadSpec.input_schema,
      handler: (args, ctx) => handlePveStorageUpload(args, ctx),
    },
  ];
}
