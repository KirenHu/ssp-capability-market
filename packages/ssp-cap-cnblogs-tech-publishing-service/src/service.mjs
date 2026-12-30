import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { resolveConfig } from './core/lib/types/config.js';
import { AuthStore } from './core/lib/types/auth.js';
import { CnbApi } from './core/lib/types/api.js';
import { parseFrontMatter } from './core/lib/types/frontmatter.js';
import { StateStore } from './core/lib/types/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'cnblogs_tech_publishing_ops',
      description: map.cnblogs_tech_publishing_ops.description,
      inputSchema: map.cnblogs_tech_publishing_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedMd = null;
        if (typeof input.markdown_path === 'string' && input.markdown_path.length > 0) {
          const r = sandbox.resolve(input.markdown_path, { mustExist: false, allowRoot: true });
          if (r !== sandbox.root) resolvedMd = r;
        }

        const stateDir = path.join(dataDir, 'cnblogs-state');
        const apiBase = String(input.api_base || process.env.CNBLOGS_API_BASE || '').replace(/\/+$/, '');
        const cfg = resolveConfig({
          stateDir,
          ...(apiBase ? { openapi: `${apiBase}/api`, blogBackend: `${apiBase}/api` } : {}),
        });

        const action = input.action;
        if (!action) {
          const auth = new AuthStore({ config: cfg, env: process.env });
          const resolved = await auth.resolve();
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(resolved?.token),
              state_dir: 'cnblogs-state',
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'parse_frontmatter') {
          let mdText = typeof input.body === 'string' ? input.body : '';
          if (resolvedMd) {
            if (!fs.existsSync(resolvedMd)) throw new Error(`Markdown file not found inside --data: ${input.markdown_path}`);
            mdText = fs.readFileSync(resolvedMd, 'utf8');
          }
          const parsed = parseFrontMatter(mdText);
          return { ok: true, action, data: parsed };
        }

        if (action === 'save_post' && input.approved !== true) {
          const err = new Error('save_post requires explicit approved: true');
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        const auth = new AuthStore({ config: cfg, env: process.env });
        const resolved = await auth.resolve();
        const token = resolved?.token || '';
        if (!token) {
          const err = new Error('Missing CNBlogs token (inject CNBLOGS_ACCESS_TOKEN)');
          err.code = 'E_MISSING_CREDENTIAL';
          throw err;
        }

        const client = new CnbApi(cfg, token);
        const store = new StateStore(path.join(stateDir, 'state.json'));

        let data;
        if (action === 'account_info') {
          const acct = await client.getAccount();
          store.setAccount(acct);
          data = acct;
        } else if (action === 'list_posts') {
          data = await client.listPosts({ page: 1, pageSize: 20 });
        } else if (action === 'get_post') {
          if (input.post_id == null) throw new Error('post_id is required');
          data = await client.getPost(Number(input.post_id));
        } else if (action === 'save_post') {
          let title = String(input.title || '');
          let postBody = String(input.body || '');
          if (resolvedMd) {
            if (!fs.existsSync(resolvedMd)) throw new Error(`Markdown file not found inside --data: ${input.markdown_path}`);
            const fm = parseFrontMatter(fs.readFileSync(resolvedMd, 'utf8'));
            if (!title && fm.data.title) title = String(fm.data.title);
            postBody = fm.body;
          }
          const saved = await client.savePost({
            id: Number(input.post_id || -1),
            title: title || 'Untitled Post',
            postBody,
            isMarkdown: true,
            isPublished: input.is_published === true,
            isDraft: input.is_published !== true,
            postType: 1,
            accessPermission: 0,
          });
          if (resolvedMd) {
            store.setFile(resolvedMd, { postId: saved.id, url: saved.url, title: saved.title, updatedAt: new Date().toISOString() });
          }
          data = saved;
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
