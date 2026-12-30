import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { Cloud189 } from './core/src/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function checkNoPathEscape(sandbox, val) {
  if (typeof val === 'string' && val.length > 0) {
    if (val.includes('..') || val.includes('\0') || path.isAbsolute(val) || val.includes('\\')) {
      sandbox.resolve(val, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'cloud189_storage_ops',
      description: map.cloud189_storage_ops.description,
      inputSchema: map.cloud189_storage_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let sessionPath = path.join(dataDir, 'cloud189-session.json');
        if (typeof input.session_file === 'string' && input.session_file.length > 0) {
          const resolved = sandbox.resolve(input.session_file, { mustExist: false, allowRoot: true });
          if (resolved !== sandbox.root) sessionPath = resolved;
        }
        checkNoPathEscape(sandbox, input.folder_id);
        checkNoPathEscape(sandbox, input.file_id);

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              session_file: path.relative(sandbox.root, sessionPath),
              session_exists: fs.existsSync(sessionPath),
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'mkdir' && input.approved !== true) {
          const err = new Error('mkdir requires explicit approved: true');
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        const client = new Cloud189({
          sessionPath,
          apiBase: input.api_base || process.env.CLOUD189_API_BASE || '',
          cloudBase: input.cloud_base || process.env.CLOUD189_CLOUD_BASE || '',
        });

        let data;
        if (action === 'list_files') {
          data = await client.listFolder(input.folder_id || '-11');
        } else if (action === 'search') {
          data = await client.search(input.keyword, { folderId: input.folder_id || '-11' });
        } else if (action === 'get_download_url') {
          data = await client.downloadUrl(input.file_id);
        } else if (action === 'mkdir') {
          data = await client.mkdir(input.name, { parentId: input.folder_id || '-11' });
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
        return {
          ok: true,
          action,
          data,
          ...(pi.length > 0 ? { security_warnings: pi } : {}),
        };
      },
    },
  ];
}
