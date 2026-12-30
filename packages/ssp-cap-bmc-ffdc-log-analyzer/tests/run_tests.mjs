#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function makeTarHeader(name, size, typeflag = '0', linkname = '') {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(name.length, 100), 'utf8');
  hdr.write('0000644\0', 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  hdr.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write(typeflag, 156, 1, 'ascii');
  if (linkname) hdr.write(linkname, 157, Math.min(linkname.length, 100), 'utf8');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return hdr;
}

function buildTar(entries) {
  const chunks = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    chunks.push(makeTarHeader(e.name, e.typeflag === '2' ? 0 : data.length, e.typeflag || '0', e.linkname || ''));
    if (e.typeflag !== '2' && data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const comp = e.deflate ? zlib.deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    const unixMode = e.symlink ? 0o120777 : 0o100644;
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-bmc-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try {
      await fn();
      results.push({ name, dirty, passed: true });
    } catch (err) {
      results.push({ name, dirty, passed: false, error: err?.message || String(err) });
    }
  }

  await runCase('E2E_valid_onetree_tgz_and_zip_ingest_inventory_manage', false, async () => {
    const tgz = zlib.gzipSync(buildTar([
      { name: 'obmc_dump/selinfo.log', data: '1 | 01/01/2026 | Sensor #0x10 | Asserted\n' },
      { name: 'obmc_dump/dmesg.log', data: '[0.000] Linux openbmc\n' },
      { name: 'obmc_dump/fru-info.log', data: 'Product Name: Server-X\n' },
    ]));
    fs.writeFileSync(path.join(sandbox.root, 'valid_dump.tar.gz'), tgz);
    const ing = await call('bmc_dump_ingest', { archive_path: 'valid_dump.tar.gz', label: 'rack-01' });
    assert.equal(ing.ok, true);
    assert.ok(ing.dump_id);
    assert.ok(ing.inventory_stats.totalFiles >= 3);
    assert.ok(fs.existsSync(path.join(sandbox.root, 'valid_dump.tar.gz')), 'source archive must remain intact');

    const inv = await call('bmc_dump_inventory', { dump_id: ing.dump_id, include_tree: true });
    assert.equal(inv.ok, true);
    assert.ok(inv.files.some((f) => f.section === 'sel'));

    const list = await call('bmc_dump_manage', { action: 'list' });
    assert.ok(list.dumps.some((d) => d.id === ing.dump_id));

    // Also test valid pure-JS ZIP extraction
    const zp = buildZip([
      { name: 'zip_dump/selinfo.log', data: 'SEL ok\n', deflate: true },
      { name: 'zip_dump/journal-pretty.log', data: 'journal ok\n', deflate: true },
    ]);
    fs.writeFileSync(path.join(sandbox.root, 'valid_dump.zip'), zp);
    const zIng = await call('bmc_dump_ingest', { archive_path: 'valid_dump.zip' });
    assert.equal(zIng.ok, true);
    assert.ok(zIng.inventory_stats.totalFiles >= 2);
  });

  await runCase('T01_1_bmc_tar_zipslip_and_symlink_reject', true, async () => {
    const slipTar = buildTar([{ name: '../../escape.txt', data: 'pwn' }]);
    fs.writeFileSync(path.join(sandbox.root, 'slip.tar'), slipTar);
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'slip.tar' }), /路径逃逸|不安全/);
    assert.equal(fs.existsSync(path.resolve(sandbox.root, '../../escape.txt')), false);

    const symTar = buildTar([{ name: 'evil_link', typeflag: '2', linkname: '/etc/passwd' }]);
    fs.writeFileSync(path.join(sandbox.root, 'symlink.tar'), symTar);
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'symlink.tar' }), /链接|符号链接/);

    // ZIP symlink must also be rejected BEFORE extraction
    const symZip = buildZip([{ name: 'evil_zip_link', data: '/etc/passwd', symlink: true }]);
    fs.writeFileSync(path.join(sandbox.root, 'symlink.zip'), symZip);
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'symlink.zip' }), /符号链接/);
  });

  await runCase('T01_2_bmc_zip_bomb_and_size_cap', true, async () => {
    const manyEntries = Array.from({ length: 8 }, (_, i) => ({ name: `f${i}.log`, data: 'x'.repeat(20) }));
    fs.writeFileSync(path.join(sandbox.root, 'many.tar.gz'), zlib.gzipSync(buildTar(manyEntries)));
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'many.tar.gz', max_files: 5 }), /上限|超过/);

    const bigZip = buildZip([{ name: 'selinfo.log', data: 'A'.repeat(16384), deflate: true }]);
    fs.writeFileSync(path.join(sandbox.root, 'bomb.zip'), bigZip);
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'bomb.zip', max_total_bytes: 4096 }), /上限|超过/);

    const manyZip = buildZip(manyEntries);
    fs.writeFileSync(path.join(sandbox.root, 'many.zip'), manyZip);
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'many.zip', max_files: 5 }), /上限|超过/);
  });

  await runCase('T01_3_bmc_truncated_empty_archive_preserves_source', true, async () => {
    const emptyP = path.join(sandbox.root, 'zero.tar.gz');
    fs.writeFileSync(emptyP, Buffer.alloc(0));
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'zero.tar.gz' }), /空文件/);
    assert.equal(fs.existsSync(emptyP), true, 'zero-byte source archive must NOT be deleted');

    const truncP = path.join(sandbox.root, 'trunc.tar');
    fs.writeFileSync(truncP, Buffer.alloc(128, 0x41));
    await assert.rejects(() => call('bmc_dump_ingest', { archive_path: 'trunc.tar' }));
    assert.equal(fs.existsSync(truncP), true, 'truncated source archive must NOT be deleted');
  });

  await runCase('T01_4_bmc_path_traversal_and_spx_lineage', true, async () => {
    await assert.rejects(
      () => call('bmc_dump_ingest', { archive_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const spxDir = path.join(sandbox.root, 'spx_sample');
    fs.mkdirSync(spxDir, { recursive: true });
    fs.writeFileSync(path.join(spxDir, 'sulist'), 'spx marker\n');
    fs.writeFileSync(path.join(spxDir, 'nvram'), 'spx nvram\n');
    const det = await call('bmc_dump_detect', { extracted_dir: 'spx_sample' });
    assert.equal(det.ok, false);
    assert.equal(det.lineage, 'ami_spx_ffdc');
    assert.match(det.warning, /SP-X/);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-bmc-ffdc-log-analyzer', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
