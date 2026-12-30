import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

function scanObjectForPromptInjection(obj) {
  const res = sanitizeUntrustedText(typeof obj === 'string' ? obj : JSON.stringify(obj ?? ''));
  return res.flags || [];
}
import { CapabilityStore } from './core/lib/remotes.js';
import * as ops from './core/lib/operations.js';
import { WebdavError } from './core/lib/webdav.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function rejectHomePath(p) {
  if (typeof p === 'string' && (p === '~' || p.startsWith('~/') || p.startsWith('~\\'))) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory path is forbidden in tenant sandbox: ${p}`);
  }
}

function scrubPassword(msg, password) {
  if (!password) return String(msg ?? '');
  return String(msg ?? '').split(password).join('[REDACTED]');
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
        // Validate any local_path or path BEFORE network or auth checks!
        if (typeof input.path === 'string' && input.path.length > 0) {
          rejectHomePath(input.path);
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedLocal = null;
        if (typeof input.local_path === 'string' && input.local_path.length > 0) {
          rejectHomePath(input.local_path);
          resolvedLocal = sandbox.resolve(input.local_path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.remote_path === 'string' && /(^|[\/])\.\.([\/]|$)/.test(input.remote_path)) {
          throw new SandboxError('E_SANDBOX_VIOLATION', `Path traversal segment in remote_path is forbidden: ${input.remote_path}`);
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(input.url || process.env.WEBDAV_URL),
              sandbox_ready: true,
            },
          };
        }

        const env = {
          ...process.env,
          ...(input.url ? { WEBDAV_URL: String(input.url) } : {}),
        };
        const password = env.WEBDAV_PASSWORD || '';
        const capStore = new CapabilityStore(path.join(dataDir, 'webdav', 'capabilities.json'));
        const config = { remotes: [], prefs: {}, capabilities: capStore };

        try {
          let data;
          if (action === 'check') {
            data = await ops.check(config, { env });
          } else if (action === 'list') {
            data = await ops.list(config, { env, path: input.remote_path || '/' });
          } else if (action === 'stat') {
            data = await ops.stat(config, { env, path: input.remote_path || '/' });
          } else if (action === 'read') {
            data = await ops.read(config, { env, path: input.remote_path, maxBytes: input.max_bytes });
          } else if (action === 'download') {
            if (!input.local_path) throw new Error('local_path is required for download');
            const abs = sandbox.resolve(input.local_path, { mustExist: false, allowRoot: false });
            data = await ops.download(config, { env, path: input.remote_path, local: abs });
            data.local = path.relative(sandbox.root, data.local);
          } else if (action === 'upload') {
            if (!input.local_path) throw new Error('local_path is required for upload');
            const abs = sandbox.resolve(input.local_path, { mustExist: true, allowRoot: false });
            const rp = String(input.remote_path || '/');
            const remoteDir = rp.endsWith('/') ? rp : path.posix.dirname(rp);
            const remoteName = rp.endsWith('/') ? path.basename(abs) : path.posix.basename(rp);
            data = await ops.upload(config, { env, local: abs, remoteDir, remoteName });
            data.local = path.relative(sandbox.root, data.local);
          } else if (action === 'mkdir') {
            data = await ops.mkdir(config, { env, path: input.remote_path });
          } else if (action === 'move') {
            if (input.approved !== true) {
              const e = new Error('move requires explicit approved=true');
              e.code = 'E_APPROVAL_REQUIRED';
              throw e;
            }
            data = await ops.move(config, { env, from: input.remote_path, to: input.dest_remote_path });
          } else if (action === 'delete') {
            if (input.approved !== true) {
              const e = new Error('delete requires explicit approved=true');
              e.code = 'E_APPROVAL_REQUIRED';
              throw e;
            }
            data = await ops.remove(config, { env, path: input.remote_path });
          } else {
            throw new Error(`Unsupported WebDAV action: ${action}`);
          }
          const piFindings = scanObjectForPromptInjection(data);
          return {
            ok: true,
            action,
            data,
            ...(piFindings.length > 0 ? { security_warnings: piFindings } : {}),
          };
        } catch (err) {
          if (err instanceof SandboxError) throw err;
          const cleanErr = new Error(scrubPassword(err?.message || String(err), password));
          cleanErr.code = err?.code || (err instanceof WebdavError ? `E_WEBDAV_${err.status}` : 'E_WEBDAV_ERROR');
          if (err?.status) cleanErr.status = err.status;
          if (err?.notWebdav) cleanErr.notWebdav = true;
          if (err?.hint) cleanErr.hint = scrubPassword(err.hint, password);
          throw cleanErr;
        }
      },
    },
  ];
}
