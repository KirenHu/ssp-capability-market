#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-bib';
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

  await run('W2C_S55_T1_single_word_western_author_apa_no_dangling_comma', true, async () => {
    const res = await call('format_gbt7714_citations', {
      style: 'apa',
      records: [{ title: 'Republic', authors: ['Plato'], year: 1998, journal: 'Classics', type: 'journal' }],
    });
    assert.ok(res.citations[0].startsWith('Plato (1998)'), `Expected "Plato (1998)", got: ${res.citations[0]}`);
    assert.ok(!res.citations[0].includes('Plato, '));
  });

  await run('W2C_S55_T2_mixed_cn_en_4plus_authors_gbt_truncation', true, async () => {
    const res = await call('format_gbt7714_citations', {
      style: 'gbt7714-2025',
      records: [{
        title: '中文学术大模型评测基准研究',
        authors: ['张三', '李四', '王五', '赵六', '钱七'],
        journal: '计算机学报',
        year: 2025,
        doi: '10.1234/test.2025.01',
        type: 'journal',
        language: 'zh',
      }],
    });
    const c = res.citations[0];
    assert.ok(c.includes('张三, 李四, 王五, 等.'), `Expected 3 authors + 等, got: ${c}`);
    assert.ok(c.includes('[J]'));
    assert.ok(c.includes('DOI:10.1234/test.2025.01.'));
  });

  await run('W2C_S55_T3_malformed_doi_future_year_and_duplicate_id', true, async () => {
    const res = await call('parse_and_validate_cn_bibliography', {
      records: [
        { recordId: 'R1', title: 'Valid Title', authors: ['张三'], year: 2024, type: 'journal' },
        { recordId: 'R1', title: '   ', authors: [], year: 2099, doi: 'not-a-doi', type: 'journal' },
      ],
    });
    assert.equal(res.has_errors, true);
    const str = JSON.stringify(res.issues);
    assert.ok(str.includes('duplicate'));
    assert.ok(str.includes('title') || str.includes('missing'));
    assert.ok(str.includes('doi') || str.includes('DOI'));
    assert.ok(str.includes('2099') || str.includes('year'));
  });

  await run('W2C_S55_T4_utf8_bom_crlf_cnki_export_and_path_escape', true, async () => {
    const cnki = '\ufeffRT Journal Article\r\nA1 张三;李四\r\nT1 深度学习综述\r\nJF 软件学报\r\nYR 2025\r\nDO 10.13328/j.cnki.jos.001\r\n\r\n';
    fs.writeFileSync(path.join(sandbox.root, 'cnki.txt'), cnki, 'utf8');
    const res = await call('parse_and_validate_cn_bibliography', { file_path: 'cnki.txt', format: 'auto' });
    assert.equal(res.records.length, 1);
    assert.equal(res.records[0].title, '深度学习综述');
    await assert.rejects(() => call('parse_and_validate_cn_bibliography', { file_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cn-bib-gbt7714-formatter', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
