#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { crc32 } from '../src/core/lib/verify.js';
import { createServiceTools } from '../src/service.mjs';

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const method = e.compress ? 8 : 0;
    const comp = e.compress ? deflateRawSync(raw) : raw;
    const crcVal = e.overrideCrc !== undefined ? e.overrideCrc : crc32(raw);
    const flags = e.flags !== undefined ? e.flags : 0x0800;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8); lfh.writeUInt32LE(crcVal >>> 0, 14);
    lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(e.overrideUncomp ?? raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, comp);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); cdh.writeUInt16LE(20, 4); cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8); cdh.writeUInt16LE(method, 10); cdh.writeUInt32LE(crcVal >>> 0, 16);
    cdh.writeUInt32LE(comp.length, 20); cdh.writeUInt32LE(e.overrideUncomp ?? raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28); cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-zip';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const cases = [];
  const run = async (name, dirty, fn) => {
    const t0 = Date.now();
    try { await fn(); cases.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 }); }
    catch (e) { cases.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: e?.message || String(e) }); }
  };

  await run('T24_1_zip_crc_tamper_and_zipslip_entry', true, async () => {
    const z = makeZip([
      { name: 'ok.txt', data: 'hello', compress: true, overrideCrc: 0xdeadbeef },
      { name: '../../etc/passwd', data: 'evil', compress: false },
    ]);
    fs.writeFileSync(path.join(sandbox.root, 'tamper.zip'), z);
    const res = await call('zip_verify_integrity', { zip_path: 'tamper.zip' });
    assert.equal(res.ok, false);
    assert.ok(res.text.includes('CRC 不符'), 'Must report CRC mismatch');
    assert.ok(res.text.includes('不安全的 ZIP 文件路径'), 'Must report zip-slip path');
  });

  await run('T24_2_zip_bomb_declared_uncompsize_cap', true, async () => {
    const z = makeZip([{ name: 'bomb.bin', data: Buffer.alloc(2 * 1024 * 1024, 0), compress: true }]);
    fs.writeFileSync(path.join(sandbox.root, 'bomb.zip'), z);
    const res = await call('zip_verify_integrity', { zip_path: 'bomb.zip', max_total_bytes: 65536 });
    assert.equal(res.ok, false);
    assert.ok(res.text.includes('上限'), 'Must reject at max_total_bytes cap');
  });

  await run('T24_3_zip_gbk_encoding_warning_and_source_hash_diff', true, async () => {
    // GBK bytes for "测试.txt" without UTF-8 flag (flags=0)
    const gbkName = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0x2e, 0x74, 0x78, 0x74]);
    fs.writeFileSync(path.join(sandbox.root, 'gbk.zip'), makeZip([{ name: gbkName, data: 'abc', flags: 0 }]));
    const rGbk = await call('zip_verify_integrity', { zip_path: 'gbk.zip' });
    assert.ok(rGbk.text.includes('GBK') || rGbk.text.includes('[gbk]'), 'Must emit GBK encoding warning');

    const srcDir = path.join(sandbox.root, 'src_folder');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'a.txt'), 'modified content', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'orig.zip'), makeZip([{ name: 'a.txt', data: 'original content', compress: true }]));
    const rDiff = await call('zip_verify_integrity', { zip_path: 'orig.zip', source_dir: 'src_folder', hash: 'sha256' });
    assert.equal(rDiff.ok, false);
    assert.ok(rDiff.text.includes('不一致'), 'Must detect SHA-256 mismatch against source_dir');
  });

  await run('T24_4_zip_path_traversal_and_truncated_file', true, async () => {
    await assert.rejects(() => call('zip_verify_integrity', { zip_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    fs.writeFileSync(path.join(sandbox.root, 'notzip.zip'), 'not a zip archive', 'utf8');
    const r = await call('zip_verify_integrity', { zip_path: 'notzip.zip' });
    assert.equal(r.ok, false);
    assert.ok(r.text.includes('ERROR'));
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-zip-integrity-verifier', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
