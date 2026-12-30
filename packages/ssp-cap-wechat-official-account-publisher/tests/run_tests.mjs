#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-wechat');
const pythonBin = opts.python || process.env.SSP_PYTHON || 'python3';
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const APPID = 'wx_mock_oa_01';
const SECRET = 'wx_ephemeral_secret_778899';
const TOKEN = 'tok_secret_99_mock_access';

function startMockWeChat() {
  const state = { force40164: false, publishCalls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/cgi-bin/stable_token' && req.method === 'POST') {
        if (state.force40164) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            errcode: 40164,
            errmsg: `invalid ip not in whitelist access_token=${TOKEN} secret=${SECRET}`,
          }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ access_token: TOKEN, expires_in: 7200 }));
      }
      if (u.searchParams.get('access_token') !== TOKEN) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ errcode: 40001, errmsg: `invalid credential access_token=${u.searchParams.get('access_token')}` }));
      }
      if (u.pathname === '/cgi-bin/material/add_material') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ media_id: 'media_cover_001', url: 'https://mmbiz.example/cover.png' }));
      }
      if (u.pathname === '/cgi-bin/draft/add') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ media_id: 'draft_media_001' }));
      }
      if (u.pathname === '/cgi-bin/freepublish/submit') {
        state.publishCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ errcode: 0, publish_id: 'pub_001' }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, apiBase: `http://127.0.0.1:${server.address().port}`, state }));
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockWeChat();
try {
  await runCase('e2e_loopback_render_cover_upload_draft_and_approved_publish', false, async () => {
    process.env.WECHAT_APPID = APPID;
    process.env.WECHAT_APPSECRET = SECRET;
    process.env.WECHAT_API_BASE = mock.apiBase;

    fs.writeFileSync(path.join(dataDir, 'post.md'), '## 季度回顾\n\n**效率提升 40%**。\n', 'utf8');
    const rendered = await tools.wechat_oa_render_and_publish.handler(
      { action: 'render_markdown', markdown_path: 'post.md' },
      { dataDir, sandbox, pythonBin }
    );
    assert.ok(rendered.data.html.includes('<strong'));

    const cover = await tools.wechat_oa_render_and_publish.handler(
      { action: 'make_cover', title: '企业自动化实践', cover_path: 'covers/main.png' },
      { dataDir, sandbox, pythonBin }
    );
    assert.equal(cover.data.width, 900);
    assert.equal(cover.data.height, 383);

    const up = await tools.wechat_oa_render_and_publish.handler(
      { action: 'upload_cover', cover_path: 'covers/main.png' },
      { dataDir, sandbox, pythonBin }
    );
    assert.equal(up.data.media_id, 'media_cover_001');

    const draft = await tools.wechat_oa_render_and_publish.handler(
      { action: 'add_draft', title: '季度回顾', markdown_path: 'post.md', thumb_media_id: up.data.media_id },
      { dataDir, sandbox, pythonBin }
    );
    assert.equal(draft.data.media_id, 'draft_media_001');

    const pub = await tools.wechat_oa_render_and_publish.handler(
      { action: 'submit_publish', draft_media_id: draft.data.media_id, approved: true },
      { dataDir, sandbox, pythonBin }
    );
    assert.equal(pub.data.publish_id, 'pub_001');
  });

  await runCase('W2D20_T1_wechat_errcode_40001_redacts_token_and_secret', true, async () => {
    mock.state.force40164 = true;
    let caught = null;
    try {
      await tools.wechat_oa_render_and_publish.handler(
        { action: 'add_draft', title: 'AuthFail', api_base: mock.apiBase },
        { dataDir, sandbox, pythonBin }
      );
    } catch (err) {
      caught = err;
    } finally {
      mock.state.force40164 = false;
    }
    assert.ok(caught, 'Expected WeChat 40164 error');
    assert.equal(caught.errcode, 40164);
    assert.ok(!caught.message.includes(TOKEN), 'access_token must be redacted');
    assert.ok(!caught.message.includes(SECRET), 'WECHAT_APPSECRET must be redacted');
  });

  await runCase('W2D20_T2_render_md_xss_and_pillow_cover_generation', true, async () => {
    fs.writeFileSync(path.join(dataDir, 'xss.md'), '# 安全测试\n\n<script>alert(1)</script> 正常段落\n', 'utf8');
    const rendered = await tools.wechat_oa_render_and_publish.handler(
      { action: 'render_markdown', markdown_path: 'xss.md' },
      { dataDir, sandbox, pythonBin }
    );
    assert.ok(!rendered.data.html.includes('<script>'), 'Raw script tag must be HTML-escaped');
    assert.ok(rendered.data.html.includes('&lt;script&gt;'));

    const cover = await tools.wechat_oa_render_and_publish.handler(
      { action: 'make_cover', title: '中文标题封面测试', cover_path: 'covers/cjk.png' },
      { dataDir, sandbox, pythonBin }
    );
    const bytes = fs.readFileSync(path.join(dataDir, 'covers/cjk.png'));
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  await runCase('W2D20_T3_path_traversal_and_unapproved_publish', true, async () => {
    await assert.rejects(
      () => tools.wechat_oa_render_and_publish.handler({ action: 'render_markdown', markdown_path: '../../etc/passwd' }, { dataDir, sandbox, pythonBin }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.wechat_oa_render_and_publish.handler({ action: 'render_markdown', markdown_path: '~/secret.md' }, { dataDir, sandbox, pythonBin }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const callsBefore = mock.state.publishCalls;
    await assert.rejects(
      () => tools.wechat_oa_render_and_publish.handler({ action: 'submit_publish', draft_media_id: 'draft_media_001', approved: false }, { dataDir, sandbox, pythonBin }),
      (err) => err.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.publishCalls, callsBefore, 'Unapproved publish must not invoke HTTP API');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-wechat-official-account-publisher', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
