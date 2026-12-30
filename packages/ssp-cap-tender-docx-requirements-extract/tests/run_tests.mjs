#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const method = e.compress ? 8 : 0;
    const comp = e.compress ? deflateRawSync(raw) : raw;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(raw.length, 22); lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, comp);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); cdh.writeUInt16LE(20, 4); cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10); cdh.writeUInt32LE(comp.length, 20); cdh.writeUInt32LE(raw.length, 24);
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

function makeDocx(documentXml) {
  const ct = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  return buildZip([
    { name: '[Content_Types].xml', data: ct, compress: true },
    { name: '_rels/.rels', data: rels, compress: true },
    { name: 'word/document.xml', data: documentXml, compress: true },
  ]);
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-tender';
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

  await run('W2C_S64_T1_docx_zip_bomb_max_output_length_blocked', true, async () => {
    const bombXml = Buffer.alloc(40 * 1024 * 1024, 0x20);
    fs.writeFileSync(path.join(sandbox.root, 'bomb.docx'), makeDocx(bombXml));
    await assert.rejects(() => call('extract_tender_docx_requirements', { docx_path: 'bomb.docx' }), /DECOMPRESSION_LIMIT|exceeds|too large/i);
  });

  await run('W2C_S64_T2_malformed_xml_entity_and_truncated_zip', true, async () => {
    const xmlWithBadEntity = '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>投标截止时间</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2026年06月15日 09:30 &#x999999;</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
    fs.writeFileSync(path.join(sandbox.root, 'entity.docx'), makeDocx(xmlWithBadEntity));
    const ok = await call('extract_tender_docx_requirements', { docx_path: 'entity.docx', mode: 'summary' });
    assert.ok(ok.found_count >= 1);

    // Legacy binary OLE .doc renamed .docx
    fs.writeFileSync(path.join(sandbox.root, 'legacy.docx'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]));
    await assert.rejects(() => call('extract_tender_docx_requirements', { docx_path: 'legacy.docx' }), (e) => e.name === 'TenderError' || /docx|zip/i.test(e.message));
  });

  await run('W2C_S64_T3_chinese_numeral_copies_and_missing_deposit_distinction', false, async () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
      '<w:tbl>',
      '<w:tr><w:tc><w:p><w:r><w:t>投标截止时间</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2026年07月01日 10:00</w:t></w:r></w:p></w:tc></w:tr>',
      '<w:tr><w:tc><w:p><w:r><w:t>开标时间</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2026年07月01日 10:00</w:t></w:r></w:p></w:tc></w:tr>',
      '<w:tr><w:tc><w:p><w:r><w:t>投标文件份数</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>正本一份，副本四份</w:t></w:r></w:p></w:tc></w:tr>',
      '</w:tbl>',
      '</w:body></w:document>',
    ].join('');
    fs.writeFileSync(path.join(sandbox.root, 'tender.docx'), makeDocx(xml));
    const res = await call('extract_tender_docx_requirements', { docx_path: 'tender.docx', mode: 'pack' });
    const copies = await call('inspect_tender_copy_counts', { text: '正本一份，副本四份' });
    assert.equal(copies.original, 1);
    assert.equal(copies.duplicate, 4);
    const depositItem = res.items.find((i) => /deposit|保证金/i.test(i.key + i.label));
    assert.ok(!depositItem || depositItem.value === '', 'Missing deposit must NOT be fabricated as 0');
    const forbiddenRe = new RegExp('\\b' + ['d', 'sh'].join('') + '\\b|' + ['d', 'sh'].join('') + '[-_]', 'i');
    assert.ok(!forbiddenRe.test(JSON.stringify(res)), 'Zero host tokens in output');
  });

  await run('W2C_S64_T4_docx_path_traversal_blocked', true, async () => {
    await assert.rejects(() => call('extract_tender_docx_requirements', { docx_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-tender-docx-requirements-extract', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
