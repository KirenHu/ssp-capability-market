#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-webdav');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const USER = 'ssp_user';
const PASS = 's3cr3t_webdav_app_pass_7788';
const EXPECTED_AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');

function startMockWebdav() {
  const files = new Map([['/docs/hello.txt', Buffer.from('Hello WebDAV 世界')]]);
  const dirs = new Set(['/', '/docs']);
  const state = { loginRedirectPath: '/redirect-login' };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://127.0.0.1');
      const decodedPath = decodeURIComponent(u.pathname).replace(/\/+$/, '') || '/';

      if (req.headers.authorization !== EXPECTED_AUTH) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MockDAV"' });
        return res.end(`Unauthorized for ${req.headers.authorization || 'none'}`);
      }

      if (decodedPath === state.loginRedirectPath) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!DOCTYPE html><html><body><h1>Please Login</h1></body></html>');
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(200, { DAV: '1, 2', Allow: 'OPTIONS, PROPFIND, GET, PUT, MKCOL, MOVE, DELETE' });
        return res.end();
      }

      if (req.method === 'PROPFIND') {
        const depth = req.headers.depth || '1';
        const items = [];
        if (decodedPath === '/entity-test') {
          const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/entity-test/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/entity-test/%E6%8A%A5%E5%91%8A%26%E6%91%98%E8%A6%81.txt</d:href>
    <d:propstat>
      <d:prop><d:displayname/><d:getcontentlength/></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><d:displayname>报告&amp;摘要.txt</d:displayname><d:getcontentlength>42</d:getcontentlength><d:resourcetype/></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          return res.end(xml);
        }

        if (files.has(decodedPath)) {
          const buf = files.get(decodedPath);
          items.push({ path: decodedPath, isDir: false, size: buf.length });
        } else if (dirs.has(decodedPath)) {
          items.push({ path: decodedPath, isDir: true, size: 0 });
          if (depth !== '0') {
            for (const d of dirs) {
              if (d !== decodedPath && path.posix.dirname(d) === decodedPath) items.push({ path: d, isDir: true, size: 0 });
            }
            for (const [fp, buf] of files) {
              if (path.posix.dirname(fp) === decodedPath) items.push({ path: fp, isDir: false, size: buf.length });
            }
          }
        } else {
          res.writeHead(404);
          return res.end('Not Found');
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${items
          .map((it) => {
            const href = it.path === '/' ? '/' : it.path.split('/').map(encodeURIComponent).join('/') + (it.isDir ? '/' : '');
            return `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:resourcetype>${it.isDir ? '<D:collection/>' : ''}</D:resourcetype><D:getcontentlength>${it.size}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
          })
          .join('')}</D:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        return res.end(xml);
      }

      if (req.method === 'MKCOL') {
        dirs.add(decodedPath);
        res.writeHead(201);
        return res.end();
      }

      if (req.method === 'PUT') {
        const parent = path.posix.dirname(decodedPath);
        if (!dirs.has(parent)) {
          res.writeHead(409);
          return res.end('Missing parent');
        }
        files.set(decodedPath, body);
        res.writeHead(201);
        return res.end();
      }

      if (req.method === 'GET') {
        if (!files.has(decodedPath)) {
          res.writeHead(404);
          return res.end('Not Found');
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(files.get(decodedPath));
      }

      if (req.method === 'DELETE') {
        files.delete(decodedPath);
        dirs.delete(decodedPath);
        res.writeHead(204);
        return res.end();
      }

      res.writeHead(405);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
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

const mock = await startMockWebdav();
try {
  process.env.WEBDAV_URL = mock.baseUrl;
  process.env.WEBDAV_USER = USER;
  process.env.WEBDAV_PASSWORD = PASS;

  await runCase('e2e_loopback_webdav_upload_list_download_delete', false, async () => {
    const chk = await tool.handler({ action: 'check' }, { dataDir, sandbox });
    assert.equal(chk.ok, true);
    assert.equal(chk.data.status, 207);

    fs.writeFileSync(path.join(dataDir, 'upload.txt'), 'SSP WebDAV payload 2026', 'utf8');
    const up = await tool.handler(
      { action: 'upload', local_path: 'upload.txt', remote_path: '/nested/upload.txt' },
      { dataDir, sandbox }
    );
    assert.equal(up.ok, true);
    assert.equal(up.data.remotePath, '/nested/upload.txt');

    const dl = await tool.handler(
      { action: 'download', remote_path: '/nested/upload.txt', local_path: 'downloaded/out.txt' },
      { dataDir, sandbox }
    );
    assert.equal(dl.ok, true);
    assert.equal(fs.readFileSync(path.join(dataDir, 'downloaded/out.txt'), 'utf8'), 'SSP WebDAV payload 2026');

    await assert.rejects(
      () => tool.handler({ action: 'delete', remote_path: '/nested/upload.txt', approved: false }, { dataDir, sandbox }),
      /approved=true/
    );
    const del = await tool.handler({ action: 'delete', remote_path: '/nested/upload.txt', approved: true }, { dataDir, sandbox });
    assert.equal(del.ok, true);
  });

  await runCase('W2B18_T1_propfind_200_html_login_redirect_guard', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'list', remote_path: '/redirect-login' }, { dataDir, sandbox }),
      (err) => err.notWebdav === true && /不是 WebDAV 响应|multistatus/i.test(err.hint || err.message)
    );
  });

  await runCase('W2B18_T2_propstat_404_ignored_and_xml_entities', true, async () => {
    const res = await tool.handler({ action: 'list', remote_path: '/entity-test' }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(res.data.entries.length, 1);
    assert.equal(res.data.entries[0].name, '报告&摘要.txt');
    assert.equal(res.data.entries[0].size, 42);
    assert.equal(res.data.entries[0].path, '/entity-test/报告&摘要.txt');
  });

  await runCase('W2B18_T3_local_upload_download_traversal_blocked', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'upload', local_path: '../../etc/passwd', remote_path: '/x' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tool.handler({ action: 'download', remote_path: '/docs/hello.txt', local_path: '~/secret.txt' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2B18_T4_401_basic_auth_no_password_leak', true, async () => {
    const badPass = 'wrong_secret_pass_leak_check_999';
    process.env.WEBDAV_PASSWORD = badPass;
    let caught = null;
    try {
      await tool.handler({ action: 'list', remote_path: '/' }, { dataDir, sandbox });
    } catch (err) {
      caught = err;
    } finally {
      process.env.WEBDAV_PASSWORD = PASS;
    }
    assert.ok(caught);
    assert.equal(caught.status, 401);
    assert.ok(!caught.message.includes(badPass), 'Basic password must not leak in error message');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-webdav-remote-storage-service',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
