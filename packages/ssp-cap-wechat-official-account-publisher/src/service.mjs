import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const PY_BRIDGE = path.join(__dirname, 'core', 'py_bridge.py');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertNotHomeTilde(p) {
  if (typeof p === 'string' && p.trim().startsWith('~')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home-relative tilde path is forbidden outside --data: ${p}`);
  }
}

function runPyBridge(payload, ctx) {
  const pyExe = ctx.pythonBin || process.env.SSP_PYTHON || 'python3';
  return new Promise((resolve, reject) => {
    const child = spawn(pyExe, [PY_BRIDGE], {
      env: {
        ...process.env,
        WECHAT_AI_OFFICE_HOME: ctx.dataDir,
        HOME: ctx.dataDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      reject(Object.assign(new Error('Python bridge timed out'), { code: 'E_TIMEOUT' }));
    }, 60000);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim()); } catch {}
      if (code !== 0 || !parsed?.ok) {
        const errObj = parsed?.error || { code: 'E_PYTHON_BRIDGE', message: (stderr || stdout || 'Python execution failed').trim() };
        const err = new Error(errObj.message || 'WeChat publisher Python error');
        err.code = errObj.code || 'E_WECHAT_ERROR';
        if (errObj.errcode !== undefined) err.errcode = errObj.errcode;
        if (errObj.errmsg !== undefined) err.errmsg = errObj.errmsg;
        return reject(err);
      }
      resolve(parsed);
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'wechat_oa_render_and_publish',
      description: map.wechat_oa_render_and_publish.description,
      inputSchema: map.wechat_oa_render_and_publish.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        for (const k of ['path', 'markdown_path', 'cover_path']) {
          if (typeof input[k] === 'string' && input[k].length > 0) {
            assertNotHomeTilde(input[k]);
            sandbox.resolve(input[k], { mustExist: false, allowRoot: true });
          }
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.WECHAT_APPID && process.env.WECHAT_APPSECRET),
              api_base: input.api_base || process.env.WECHAT_API_BASE || 'https://api.weixin.qq.com',
              sandbox_ready: true,
            },
          };
        }

        if (action === 'submit_publish' && input.approved !== true) {
          const err = new Error('submit_publish requires explicit approved=true before invoking WeChat freepublish API.');
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        if (action === 'render_markdown') {
          if (!input.markdown_path) throw new Error('markdown_path is required');
          const absMd = sandbox.resolve(input.markdown_path, { mustExist: true, allowRoot: false });
          const outHtmlAbs = sandbox.resolve(input.out_html_path || 'rendered/article.html', { mustExist: false, allowRoot: false });
          const res = await runPyBridge({ action, data_dir: dataDir, markdown_path: absMd, out_html_path: outHtmlAbs }, ctx);
          const pi = sanitizeUntrustedText(res.html);
          return {
            ok: true,
            action,
            data: { html: res.html, html_path: res.html_path, plain_chars: res.plain_chars },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'make_cover') {
          const absCover = sandbox.resolve(input.cover_path || 'covers/cover.png', { mustExist: false, allowRoot: false });
          const res = await runPyBridge({
            action,
            data_dir: dataDir,
            cover_path: absCover,
            title: input.title || 'AI 办公指南',
            category: input.category || 'shizhan',
          }, ctx);
          return { ok: true, action, data: res.cover };
        }

        if (action === 'upload_cover') {
          if (!input.cover_path) throw new Error('cover_path is required');
          const absCover = sandbox.resolve(input.cover_path, { mustExist: true, allowRoot: false });
          const res = await runPyBridge({ action, data_dir: dataDir, cover_path: absCover, api_base: input.api_base }, ctx);
          return { ok: true, action, data: res.result };
        }

        if (action === 'add_draft') {
          let contentHtml = input.content_html || '';
          if (!contentHtml && input.markdown_path) {
            const absMd = sandbox.resolve(input.markdown_path, { mustExist: true, allowRoot: false });
            const rendered = await runPyBridge({ action: 'render_markdown', data_dir: dataDir, markdown_path: absMd }, ctx);
            contentHtml = rendered.html;
          }
          const res = await runPyBridge({
            action,
            data_dir: dataDir,
            api_base: input.api_base,
            title: input.title || 'Untitled Draft',
            content_html: contentHtml || '<p>Draft body</p>',
            thumb_media_id: input.thumb_media_id || 'mock_thumb_id',
          }, ctx);
          return { ok: true, action, data: res.result };
        }

        if (action === 'submit_publish') {
          if (!input.draft_media_id) throw new Error('draft_media_id is required');
          const res = await runPyBridge({ action, data_dir: dataDir, api_base: input.api_base, draft_media_id: input.draft_media_id }, ctx);
          return { ok: true, action, data: res.result };
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
