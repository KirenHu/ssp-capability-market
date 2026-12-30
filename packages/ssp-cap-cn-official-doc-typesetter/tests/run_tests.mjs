#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-gw-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });
  const pyExe = opts.python || process.env.SSP_PYTHON || 'python3';

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('W2C_S43_T1_spec_output_path_traversal_ignored_and_blocked', true, async () => {
    const pwnOut = '/tmp/ssp_pwn_gw_' + process.pid + '.docx';
    fs.rmSync(pwnOut, { force: true });
    await assert.rejects(
      () => call('typeset_cn_official_docx', { spec: { title: '通知', body: ['正文'] }, out_docx: pwnOut }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    assert.equal(fs.existsSync(pwnOut), false);

    // spec.output attempting ../../ escape must be ignored when safe out_docx is provided
    const safeRes = await call('typeset_cn_official_docx', {
      spec: { output: '../../tmp/pwn_spec_escape.docx', title: '安全通知', body: ['正文内容'] },
      out_docx: 'safe/notice.docx',
    });
    assert.equal(safeRes.ok, true);
    assert.equal(fs.existsSync(path.join(sandbox.root, 'safe/notice.docx')), true);
    assert.equal(fs.existsSync('/tmp/pwn_spec_escape.docx'), false);
  });

  await runCase('W2C_S43_T2_xml_illegal_control_chars_in_body', true, async () => {
    const res = await call('typeset_cn_official_docx', {
      spec: {
        title: '控制字符测试\x00\x0b通知',
        body: [{ text: '正文包含非法 XML 控制字节 \x00 \x0b \x0c \x1f 以及扩展汉字 𠀀。' }],
      },
      out_docx: 'ctrl_doc.docx',
    });
    assert.equal(res.ok, true);
    const outPath = path.join(sandbox.root, res.out_docx);
    const text = execFileSync(pyExe, ['-c', 'import docx,sys; d=docx.Document(sys.argv[1]); print(chr(10).join(p.text for p in d.paragraphs))', outPath], { encoding: 'utf8' });
    assert.ok(text.includes('控制字符测试通知'));
  });

  await runCase('W2C_S43_T3_minimal_and_empty_sections_spec', true, async () => {
    const res = await call('typeset_cn_official_docx', {
      spec: { title: '关于测试的通知', body: [], red_header: null, chaosong: null, fujian: null },
      out_docx: 'minimal.docx',
    });
    assert.equal(res.ok, true);
    assert.ok(res.size_bytes > 1000);
  });

  await runCase('W2C_S43_T4_full_gbt9704_spec_zip_xml_verification', true, async () => {
    const res = await call('typeset_cn_official_docx', {
      spec: {
        red_header: '测试机关文件',
        wenhao: '测发〔2026〕1号',
        title: '关于推进标准化建设的通知',
        zhusong: '各直属单位：',
        body: [
          { text: '现将有关事项通知如下。' },
          { h1: '一、总体要求', text: '坚持高标准推进。' },
          { h2: '（一）实施步骤', text: '分阶段验收。' },
          { h3: '1. 试点验证。', text: '确保稳定运行。' },
        ],
        signoff_name: '测试机关',
        signoff_date: '2026年6月1日',
      },
      out_docx: 'full_gbt9704.docx',
    });
    assert.equal(res.ok, true);
    const outPath = path.join(sandbox.root, res.out_docx);
    const xmlCheck = execFileSync(pyExe, ['-c', 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); s=z.read("word/document.xml").decode("utf-8"); print("OK" if ("FangSong" in s or "仿宋" in s) and "关于推进标准化建设的通知" in s else "BAD")', outPath], { encoding: 'utf8' }).trim();
    assert.equal(xmlCheck, 'OK');
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cn-official-doc-typesetter', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
