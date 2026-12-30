import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { API_BASE_DEFAULT, GitcodeParamError } from './core/lib/conventions.js';
import { validateGitcodeApiBase } from './core/lib/api.js';
import { resolveToken } from './core/lib/token.js';
import { listPulls, detailPull, createPull } from './core/lib/mr.js';
import { listIssues, createIssue } from './core/lib/issue.js';
import { createComment } from './core/lib/comment.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];
  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.attachment_path === 'string' && input.attachment_path.length > 0) {
          sandbox.resolve(input.attachment_path, { mustExist: false, allowRoot: true });
        }

        const apiBase = validateGitcodeApiBase(input.api_base || process.env.GITCODE_API_BASE || API_BASE_DEFAULT);
        const action = input.action;
        if (!action) {
          const tok = resolveToken(process.env);
          return {
            ok: true,
            action: 'status',
            data: { configured: Boolean(tok?.token), api_base: apiBase, sandbox_root_ready: true },
          };
        }

        const resolved = resolveToken(process.env);
        if (!resolved?.token) {
          throw Object.assign(new Error('GITCODE_TOKEN is required and must be non-empty'), { code: 'E_AUTH_MISSING' });
        }
        const token = resolved.token;
        const tokenState = { token, valid: true };

        let data;
        try {
          if (action === 'list_mrs') {
            data = await listPulls({ owner: input.owner, repo: input.repo, state: input.state, page: input.page, per_page: input.per_page }, { apiBase, tokenState });
          } else if (action === 'get_mr') {
            data = await detailPull({ owner: input.owner, repo: input.repo, number: Number(input.number) }, { apiBase, tokenState });
          } else if (action === 'create_mr') {
            data = await createPull({ owner: input.owner, repo: input.repo, title: input.title, head: input.head || 'feature', base: input.base || 'main', body: input.body }, { apiBase, token });
          } else if (action === 'list_issues') {
            data = await listIssues({ owner: input.owner, repo: input.repo, state: input.state, page: input.page, per_page: input.per_page }, { apiBase, tokenState });
          } else if (action === 'create_issue') {
            data = await createIssue({ owner: input.owner, repo: input.repo, title: input.title, body: input.body }, { apiBase, token });
          } else if (action === 'post_comment') {
            const images = input.attachment_path ? [input.attachment_path] : undefined;
            data = await createComment(
              { owner: input.owner, repo: input.repo, number: Number(input.number), body: input.body, images },
              { apiBase, token, sandbox }
            );
          } else {
            throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
          }
        } catch (err) {
          if (err instanceof GitcodeParamError) {
            err.code = 'E_INVALID_INPUT';
          }
          throw err;
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? ''));
        return {
          ok: true,
          action,
          data,
          ...(pi.flagged ? { security_warnings: pi.flags } : {}),
        };
      },
    },
  ];
}
