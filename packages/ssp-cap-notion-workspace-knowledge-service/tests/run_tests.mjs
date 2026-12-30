#!/usr/bin/env node
import '../src/lib/quiet_sqlite.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-notion');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const ROOT_PAGE_ID = '11111111-1111-1111-1111-111111111111';
const CHILD_PAGE_ID = '22222222-2222-2222-2222-222222222222';
const TOKEN_A = 'secret_notion_tenant_A_99887766';
const TOKEN_B = 'secret_notion_tenant_B_11223344';

function startMockNotion() {
  const state = { forceStatus: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const u = new URL(req.url, 'http://127.0.0.1');

      if (state.forceStatus) {
        const st = state.forceStatus;
        res.writeHead(st, { 'Content-Type': 'application/json', ...(st === 429 ? { 'Retry-After': '0' } : {}) });
        return res.end(JSON.stringify({ object: 'error', status: st, code: st === 401 ? 'unauthorized' : 'rate_limited', message: `Denied ${req.headers.authorization || ''}` }));
      }

      if (req.headers.authorization !== `Bearer ${TOKEN_A}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ object: 'error', status: 401, code: 'unauthorized', message: `Invalid ${req.headers.authorization || ''}` }));
      }

      if (u.pathname === '/v1/users/me' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            object: 'user',
            id: 'bot-01',
            type: 'bot',
            name: 'SSP Sync Bot',
            bot: { workspace_id: 'ws-01', workspace_name: 'Enterprise Wiki', owner: { type: 'user', user: { id: 'usr-01', name: 'Admin' } } },
          })
        );
      }

      if (u.pathname === '/v1/search' && req.method === 'POST') {
        if (body?.filter?.value === 'data_source') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ object: 'list', results: [], has_more: false }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            object: 'list',
            has_more: false,
            results: [
              {
                object: 'page',
                id: ROOT_PAGE_ID,
                title: [{ plain_text: '财务合规制度总纲' }],
                url: `https://www.notion.so/${ROOT_PAGE_ID.replaceAll('-', '')}`,
                last_edited_time: '2026-12-01T10:00:00.000Z',
                archived: false,
                in_trash: false,
                parent: { type: 'workspace', workspace: true },
              },
              {
                object: 'page',
                id: CHILD_PAGE_ID,
                title: [{ plain_text: '差旅报销审批细则' }],
                url: `https://www.notion.so/${CHILD_PAGE_ID.replaceAll('-', '')}`,
                last_edited_time: '2026-12-02T10:00:00.000Z',
                archived: false,
                in_trash: false,
                parent: { type: 'page_id', page_id: ROOT_PAGE_ID },
              },
            ],
          })
        );
      }

      if (u.pathname === `/v1/pages/${ROOT_PAGE_ID}/markdown`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ markdown: '# 财务合规制度\n严格执行发票三单核对与预算审批。', truncated: false, unknown_block_ids: [] }));
      }
      if (u.pathname === `/v1/pages/${CHILD_PAGE_ID}/markdown`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ markdown: '# 差旅报销审批细则\n高铁二等座与合规电子发票自动归档。', truncated: false, unknown_block_ids: [] }));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'error', status: 404, code: 'object_not_found', message: u.pathname }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, state });
    });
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

const mock = await startMockNotion();
try {
  process.env.NOTION_API_BASE = mock.baseUrl;
  process.env.NOTION_ROOT_PAGES = ROOT_PAGE_ID;

  await runCase('W2B16_T4_notion_401_429_and_empty_db_status', true, async () => {
    delete process.env.NOTION_API_KEY;
    const emptySt = await tool.handler({ action: 'status' }, { dataDir, sandbox });
    assert.equal(emptySt.ok, true);
    assert.equal(emptySt.data.indexed_pages, 0);

    const badTok = 'secret_invalid_notion_leak_check_777';
    process.env.NOTION_API_KEY = badTok;
    mock.state.forceStatus = 401;
    let err401 = null;
    try {
      await tool.handler({ action: 'sync' }, { dataDir, sandbox });
    } catch (e) {
      err401 = e;
    } finally {
      mock.state.forceStatus = null;
    }
    assert.ok(err401);
    assert.ok(!err401.message.includes(badTok), 'API key must not leak in 401 error');

    process.env.NOTION_API_KEY = TOKEN_A;
    mock.state.forceStatus = 429;
    try {
      await assert.rejects(() => tool.handler({ action: 'sync' }, { dataDir, sandbox }), (err) => err.status === 429 && err.code === 'rate_limited' && !err.message.includes(TOKEN_A));
    } finally {
      mock.state.forceStatus = null;
    }
  });

  await runCase('e2e_loopback_notion_sync_and_read', false, async () => {
    process.env.NOTION_API_KEY = TOKEN_A;
    const synced = await tool.handler({ action: 'sync' }, { dataDir, sandbox });
    assert.equal(synced.ok, true);
    assert.equal(synced.data.indexed_pages, 2);

    const page = await tool.handler({ action: 'read', page_id: CHILD_PAGE_ID }, { dataDir, sandbox });
    assert.equal(page.ok, true);
    assert.match(page.data.content, /电子发票自动归档/);
  });

  await runCase('W2B16_T1_non_loopback_http_baseurl_rejected', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'status', base_url: 'http://evil.example.com' }, { dataDir, sandbox }),
      /loopback|HTTPS/i
    );
    const okLoop = await tool.handler({ action: 'status', base_url: mock.baseUrl }, { dataDir, sandbox });
    assert.equal(okLoop.ok, true);
  });

  await runCase('W2B16_T2_token_rotation_hmac_isolation', true, async () => {
    process.env.NOTION_API_KEY = TOKEN_B;
    try {
      await assert.rejects(
        () => tool.handler({ action: 'search', query: '电子发票' }, { dataDir, sandbox }),
        /credential|binding|sync|mismatch/i
      );
    } finally {
      process.env.NOTION_API_KEY = TOKEN_A;
    }
  });

  await runCase('W2B16_T3_fts5_special_operators_and_cjk_search', true, async () => {
    process.env.NOTION_API_KEY = TOKEN_A;
    const cjk = await tool.handler({ action: 'search', query: '电子发票' }, { dataDir, sandbox });
    assert.equal(cjk.ok, true);
    assert.ok(cjk.data.results.some((r) => r.pageId === CHILD_PAGE_ID));

    // Unmatched quotes and SQL/FTS operator injection must not crash SQLite FTS5
    const inj = await tool.handler({ action: 'search', query: '" OR 1=1 -- NEAR(a,b)' }, { dataDir, sandbox });
    assert.equal(inj.ok, true);
    assert.ok(Array.isArray(inj.data.results));
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-notion-workspace-knowledge-service',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
