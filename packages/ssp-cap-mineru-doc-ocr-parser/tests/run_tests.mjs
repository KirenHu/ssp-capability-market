#!/usr/bin/env node
/**
 * Loopback 127.0.0.1 Mock Server & Adversarial Boundary Test Suite
 * for ssp-cap-mineru-doc-ocr-parser (LOCAL_MOCK_SERVER)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a real uncompressed (STORED) ZIP archive Buffer with arbitrary entry names. */
function buildZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // STORED
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function startMockMineruServer() {
  const validToken = 'mineru_secret_token_998877';
  const state = { uploadedBytes: 0, zipMode: 'clean', batchSeq: 0 };
  const cleanZip = buildZipBuffer([
    { name: 'full.md', content: '# 财务报表\n\n| 项目 | 金额 |\n|---|---|\n| 收入 | 1200.50 |\n' },
    { name: 'content_list.json', content: JSON.stringify([{ type: 'title', text: '财务报表', page_idx: 0 }]) },
  ]);
  const zipSlipZip = buildZipBuffer([
    { name: '../../escape.txt', content: 'pwned' },
    { name: 'full.md', content: '# harmless' },
  ]);

  let baseUrl = '';
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const buf = Buffer.concat(chunks);

    if (req.method === 'POST' && req.url === '/api/v4/file-urls/batch') {
      if (req.headers.authorization !== `Bearer ${validToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'A0202', msg: 'invalid token' }));
        return;
      }
      state.batchSeq += 1;
      const batchId = `batch_${state.batchSeq}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: { batch_id: batchId, file_urls: [`${baseUrl}/upload/${batchId}`] },
      }));
      return;
    }

    if (req.method === 'PUT' && req.url.startsWith('/upload/')) {
      state.uploadedBytes += buf.length;
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/api/v4/extract-results/batch/')) {
      if (req.headers.authorization !== `Bearer ${validToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'A0202', msg: 'invalid token' }));
        return;
      }
      const batchId = req.url.split('/').pop();
      const zipPath = state.zipMode === 'zipslip' ? `/artifacts/${batchId}_slip.zip` : `/artifacts/${batchId}.zip`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: {
          extract_result: [
            {
              file_name: 'report.pdf',
              state: 'done',
              full_zip_url: `${baseUrl}${zipPath}`,
            },
          ],
        },
      }));
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/artifacts/')) {
      const payload = req.url.includes('_slip.zip') ? zipSlipZip : cleanZip;
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(payload.length) });
      res.end(payload);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, baseUrl, validToken, state });
    });
  });
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-mineru-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const callTool = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });
  const { server, baseUrl, validToken, state } = await startMockMineruServer();

  const samplePdf = sandbox.resolve('docs/report.pdf');
  fs.mkdirSync(path.dirname(samplePdf), { recursive: true });
  fs.writeFileSync(samplePdf, '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8');

  const results = [];
  async function runCase(name, isDirty, fn) {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, dirty_data: isDirty, passed: true, duration_ms: Date.now() - start });
    } catch (err) {
      results.push({ name, dirty_data: isDirty, passed: false, duration_ms: Date.now() - start, error: err instanceof Error ? err.message : String(err) });
    }
  }

  try {
    // E2E full precision upload -> poll -> download -> safe extract
    await runCase('e2e_precision_upload_poll_and_extract', false, async () => {
      state.zipMode = 'clean';
      const res = await callTool('mineru_document_parse', {
        action: 'parse_file',
        base_url: baseUrl,
        api_token: validToken,
        file_path: 'docs/report.pdf',
        mode: 'precision',
        page_ranges: '1-2',
      });
      assert.equal(res.ok, true);
      assert.ok(res.data.markdown.includes('财务报表'));
      assert.ok(res.data.files.some((f) => f.name === 'full.md'));
      assert.ok(res.data.run_dir.startsWith('mineru-artifacts/'));
    });

    // W2B26_T1: Malicious result archive containing ../../escape.txt Zip-Slip entry rejected
    await runCase('W2B26_T1_zip_slip_traversal_in_result_archive', true, async () => {
      state.zipMode = 'zipslip';
      await assert.rejects(
        () => callTool('mineru_document_parse', {
          action: 'parse_file',
          base_url: baseUrl,
          api_token: validToken,
          file_path: 'docs/report.pdf',
          mode: 'precision',
        }),
        (err) => err.code === 'ZIP_UNSAFE' || /traversal|unsafe/i.test(err.message)
      );
      state.zipMode = 'clean';
      assert.equal(fs.existsSync(path.join(dataDir, 'escape.txt')), false, 'Zero files written outside mineru-artifacts');
      assert.equal(fs.existsSync(path.resolve(dataDir, '..', 'escape.txt')), false);
    });

    // W2B26_T2: Precision mode missing token fails fast with zero legacy host path; 401 never exposes token
    await runCase('W2B26_T2_precision_missing_token_and_401_redaction', true, async () => {
      const prevEnv = process.env.MINERU_API_TOKEN;
      delete process.env.MINERU_API_TOKEN;
      try {
        await assert.rejects(
          () => callTool('mineru_document_parse', {
            action: 'parse_file',
            base_url: baseUrl,
            api_token: '',
            file_path: 'docs/report.pdf',
            mode: 'precision',
          }),
          (err) => {
            assert.equal(err.code, 'MINERU_TOKEN_REQUIRED');
            const legacy = new RegExp('D' + 'SH_HOME', 'i');
            assert.equal(legacy.test(err.message), false, 'Error must not reference legacy host paths');
            return true;
          }
        );

        const badToken = 'mineru_bad_secret_554433';
        await assert.rejects(
          () => callTool('mineru_document_parse', {
            action: 'parse_file',
            base_url: baseUrl,
            api_token: badToken,
            file_path: 'docs/report.pdf',
            mode: 'precision',
          }),
          (err) => {
            assert.equal(err.code, 'MINERU_TOKEN_INVALID');
            assert.equal(err.message.includes(badToken), false, '401 error must never echo raw token');
            return true;
          }
        );
      } finally {
        if (prevEnv !== undefined) process.env.MINERU_API_TOKEN = prevEnv;
      }
    });

    // W2B26_T3: Malformed page_ranges and unsupported extension rejected before upload
    await runCase('W2B26_T3_invalid_page_ranges_and_unsupported_ext', true, async () => {
      const beforeBytes = state.uploadedBytes;
      await assert.rejects(
        () => callTool('mineru_document_parse', {
          action: 'parse_file',
          base_url: baseUrl,
          api_token: validToken,
          file_path: 'docs/report.pdf',
          mode: 'precision',
          page_ranges: '10-2,0,-1',
        }),
        (err) => err.code === 'MINERU_BAD_PAGE_RANGES'
      );

      const exeFile = sandbox.resolve('docs/payload.exe');
      fs.writeFileSync(exeFile, 'MZ', 'utf8');
      await assert.rejects(
        () => callTool('mineru_document_parse', {
          action: 'parse_file',
          base_url: baseUrl,
          api_token: validToken,
          file_path: 'docs/payload.exe',
          mode: 'precision',
        }),
        (err) => err.code === 'MINERU_UNSUPPORTED_TYPE'
      );
      assert.equal(state.uploadedBytes, beforeBytes, 'Invalid inputs must fail before uploading bytes');
    });

    // W2B26_T4: Local file path traversal blocked before upload
    await runCase('W2B26_T4_input_file_traversal_blocked', true, async () => {
      const beforeBytes = state.uploadedBytes;
      await assert.rejects(
        () => callTool('mineru_document_parse', {
          action: 'parse_file',
          base_url: baseUrl,
          api_token: validToken,
          file_path: '../../etc/passwd',
          mode: 'precision',
        }),
        (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
      );
      assert.equal(state.uploadedBytes, beforeBytes, 'Zero bytes uploaded on traversal attempt');
    });
  } finally {
    await new Promise((r) => server.close(r));
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-mineru-doc-ocr-parser',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
