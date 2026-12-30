#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { assertSafeImportUrl, resolveSafeUploadPath } from '../src/core/dist/guards.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-weknora');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const API_KEY = 'wk_ephemeral_secret_key_771122';
const TENANT_ID = 'tenant-mock-01';

function startMockWeknora() {
  const state = { force502: false, uploadedFiles: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (state.force502) {
        state.force502 = false;
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html><body>502 Bad Gateway</body></html>');
      }
      if (req.headers['x-api-key'] !== API_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Unauthorized key ${req.headers['x-api-key'] || ''}` }));
      }
      if (req.url === '/api/v1/knowledge-bases' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'kb-allowed', name: 'Enterprise Docs' }] }));
      }
      if (req.url.startsWith('/api/v1/knowledge-bases/kb-allowed/knowledge/file') && req.method === 'POST') {
        state.uploadedFiles += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: { id: 'doc-001', title: 'guide.md', parse_status: 'completed' } }));
      }
      if (req.url === '/api/v1/knowledge-search' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ knowledge_id: 'doc-001', content: 'SSP WeKnora chunk match', score: 0.94 }] }));
      }
      if (req.url === '/api/v1/knowledge/doc-001' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: { id: 'doc-001', knowledge_base_id: 'kb-allowed', parse_status: 'completed' } }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `not found: ${req.url}` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/api/v1`, state });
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

const mock = await startMockWeknora();
try {
  process.env.WEKNORA_BASE_URL = mock.baseUrl;
  process.env.WEKNORA_ADMIN_API_KEY = API_KEY;
  process.env.WEKNORA_ADMIN_TENANT_ID = TENANT_ID;
  process.env.WEKNORA_ADMIN_ALLOWED_KB_IDS = 'kb-allowed';

  await runCase('e2e_loopback_weknora_kb_upload_and_search', false, async () => {
    const kbs = await tool.handler({ action: 'list_knowledge_bases' }, { dataDir, sandbox });
    assert.equal(kbs.ok, true);
    assert.equal(kbs.data[0].id, 'kb-allowed');

    fs.writeFileSync(path.join(dataDir, 'guide.md'), '# SSP Guide\nOffline verified.', 'utf8');
    const up = await tool.handler(
      { action: 'upload_file', knowledge_base_id: 'kb-allowed', file_path: 'guide.md' },
      { dataDir, sandbox }
    );
    assert.equal(up.ok, true);
    assert.equal(up.data.document.id, 'doc-001');
    assert.equal(mock.state.uploadedFiles, 1);

    const search = await tool.handler(
      { action: 'search_chunks', knowledge_base_id: 'kb-allowed', query: 'SSP' },
      { dataDir, sandbox }
    );
    assert.equal(search.data[0].knowledge_id, 'doc-001');
  });

  await runCase('W2B19_T1_ssrf_private_import_url_blocked', true, async () => {
    await assert.rejects(
      () =>
        tool.handler(
          { action: 'import_url', knowledge_base_id: 'kb-allowed', url: 'http://169.254.169.254/latest/meta-data/', allow_private_urls: false },
          { dataDir, sandbox }
        ),
      /private or loopback/i
    );
    await assert.rejects(
      () =>
        tool.handler(
          { action: 'import_url', knowledge_base_id: 'kb-allowed', url: 'http://127.0.0.1:8080/internal', allow_private_urls: false },
          { dataDir, sandbox }
        ),
      /private or loopback/i
    );
    assert.equal(
      assertSafeImportUrl('https://docs.example.org/spec.html', { allowPrivateImportUrls: false }, 'test'),
      'https://docs.example.org/spec.html'
    );
  });

  await runCase('W2B19_T2_upload_path_traversal_and_symlink_escape', true, async () => {
    await assert.rejects(
      () =>
        tool.handler(
          { action: 'upload_file', knowledge_base_id: 'kb-allowed', file_path: '../../etc/passwd' },
          { dataDir, sandbox }
        ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );

    const linkPath = path.join(dataDir, 'escape-link.txt');
    fs.rmSync(linkPath, { force: true });
    fs.symlinkSync('/etc/hosts', linkPath);
    try {
      await assert.rejects(
        () =>
          tool.handler(
            { action: 'upload_file', knowledge_base_id: 'kb-allowed', file_path: 'escape-link.txt' },
            { dataDir, sandbox }
          ),
        (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
      );
      // Also verify upstream guard directly blocks symlink escape
      await assert.rejects(
        () => resolveSafeUploadPath(linkPath, { allowedUploadRoots: [dataDir], maxUploadBytes: 1024 * 1024 }, dataDir),
        /outside allowedUploadRoots/i
      );
    } finally {
      fs.rmSync(linkPath, { force: true });
    }
  });

  await runCase('W2B19_T3_kb_allowlist_isolation', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'list_documents', knowledge_base_id: 'kb-forbidden-999' }, { dataDir, sandbox }),
      /not in allowedKnowledgeBaseIds/i
    );
  });

  await runCase('W2B19_T4_401_api_key_redaction_and_502_body', true, async () => {
    const badKey = 'wk_bad_secret_key_no_echo_888';
    process.env.WEKNORA_ADMIN_API_KEY = badKey;
    let caught401 = null;
    try {
      await tool.handler({ action: 'list_knowledge_bases' }, { dataDir, sandbox });
    } catch (err) {
      caught401 = err;
    } finally {
      process.env.WEKNORA_ADMIN_API_KEY = API_KEY;
    }
    assert.ok(caught401);
    assert.equal(caught401.status, 401);
    assert.ok(!caught401.message.includes(badKey), 'X-API-Key must not be echoed on 401');

    mock.state.force502 = true;
    await assert.rejects(
      () => tool.handler({ action: 'list_knowledge_bases' }, { dataDir, sandbox }),
      (err) => err.status === 502 && /502/.test(err.message)
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-weknora-kb-management-service',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
