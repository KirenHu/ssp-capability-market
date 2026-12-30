#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const method = e.deflate ? 8 : 0;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const declaredUncomp = e.fakeUncompressedSize !== undefined ? e.fakeUncompressedSize : raw.length;
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(declaredUncomp, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(declaredUncomp, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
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

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  // W2C_S39_T1: ZIP bomb (> 40 MiB deflated zeros with lying small uncompressedSize header) blocked
  await runCase('W2C_S39_T1_zip_bomb_max_output_length_blocked', true, async () => {
    const big = Buffer.alloc(40 * 1024 * 1024, 0x41);
    const bombZip = buildZip([{
      name: 'sol/11111111-2222-3333-4444-555555555555.xml',
      data: big,
      deflate: true,
      fakeUncompressedSize: 1024, // Lie in header to force inflateRawSync maxOutputLength trigger!
    }]);
    fs.writeFileSync(path.join(sandbox.root, 'bomb.smc2'), bombZip);
    await assert.rejects(
      () => tools.get('parse_sysmac_archive').handler({ archive_path: 'bomb.smc2' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED'
    );
  });

  // W2C_S39_T2: truncated ZIP central dir with lying nameLen=5000 & compressedSize=0x7FFFFFFF
  await runCase('W2C_S39_T2_truncated_zip_central_dir_oob', true, async () => {
    const buf = Buffer.alloc(68, 0);
    // Central dir at offset 0
    buf.writeUInt32LE(0x02014b50, 0);
    buf.writeUInt32LE(0x7fffffff, 20); // compressedSize
    buf.writeUInt16LE(5000, 28);       // nameLen OOB
    // EOCD at offset 46
    buf.writeUInt32LE(0x06054b50, 46);
    buf.writeUInt16LE(1, 56);
    buf.writeUInt32LE(46, 58);
    buf.writeUInt32LE(0, 62);
    fs.writeFileSync(path.join(sandbox.root, 'oob.smc2'), buf);
    await assert.rejects(
      () => tools.get('list_sysmac_archive_entries').handler({ archive_path: 'oob.smc2' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'MALFORMED_ARCHIVE'
    );
  });

  // W2C_S39_T3: 0-byte file and non-ZIP ASCII text rejected cleanly
  await runCase('W2C_S39_T3_non_zip_binary_and_empty_file', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'empty.smc2'), Buffer.alloc(0));
    fs.writeFileSync(path.join(sandbox.root, 'plain.smc2'), 'NOT A ZIP FILE');
    await assert.rejects(
      () => tools.get('parse_sysmac_archive').handler({ archive_path: 'empty.smc2' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'MALFORMED_ARCHIVE'
    );
    await assert.rejects(
      () => tools.get('parse_sysmac_archive').handler({ archive_path: 'plain.smc2' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'MALFORMED_ARCHIVE'
    );
  });

  // W2C_S39_T4: valid synthetic .smc2 parses POUs/variables + traversal blocked
  await runCase('W2C_S39_T4_valid_synthetic_smc2_and_path_escape', true, async () => {
    const pouGuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const oem = `<Solution><Entity id="11111111-1111-1111-1111-111111111111" type="Program" name="MainProg"><ChildEntities><Entity id="${pouGuid}" type="PouBody" subtype="Ladder" name="Section0" DN="Section0"/></ChildEntities></Entity></Solution>`;
    const slwd = '[SLWD version=1.0]\n++\tMotorRun\tBOOL\t\t\n';
    const pouJson = JSON.stringify({ CMT: 'Start motor', CLs: [{ __type: 'LD', Var: 'StartBtn' }, { __type: 'ST', Var: 'MotorRun' }] });
    const zipBuf = buildZip([
      { name: 'sol/project.oem', data: oem, deflate: true },
      { name: 'sol/22222222-2222-2222-2222-222222222222.xml', data: slwd, deflate: true },
      { name: `sol/${pouGuid}.xml`, data: pouJson, deflate: true },
    ]);
    fs.writeFileSync(path.join(sandbox.root, 'valid.smc2'), zipBuf);
    const parsed = await tools.get('parse_sysmac_archive').handler({ archive_path: 'valid.smc2' }, { dataDir: sandbox.root, sandbox });
    assert.equal(parsed.pou_count, 1);
    assert.equal(parsed.variable_table_count, 1);
    assert.equal(parsed.pous[0].rung_count, 1);
    assert.ok(parsed.pous[0].entity_path.includes('MainProg'));

    await assert.rejects(
      () => tools.get('parse_sysmac_archive').handler({ archive_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-plc-sysmac-archive-parser', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
