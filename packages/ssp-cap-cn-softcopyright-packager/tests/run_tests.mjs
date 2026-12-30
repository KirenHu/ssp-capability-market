#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, PKG_ROOT } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-softcr-test-'));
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

  await runCase('W2C_S36_T1_manualgen_image_traversal_blocked', true, async () => {
    await assert.rejects(
      () => call('generate_copyright_manual_docx', {
        software_name: 'DemoSoft',
        version: 'V1.0',
        sections: [{ heading: 'Overview', paragraphs: ['Test'], image: '../../etc/hosts' }],
        out_docx: 'bad_manual.docx',
      }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('generate_copyright_manual_docx', {
        software_name: 'DemoSoft',
        version: 'V1.0',
        sections: [{ heading: 'Overview', paragraphs: ['Test'], image: '~/secret.png' }],
        out_docx: 'bad_manual2.docx',
      }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2C_S36_T2_source_dir_with_binary_and_symlink_files', true, async () => {
    const repo = path.join(sandbox.root, 'repo_mix');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'app.py'), Array.from({ length: 40 }, (_, i) => `def fn_${i}():\n    return ${i}`).join('\n') + '\n');
    fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x89, 0x50]));
    fs.symlinkSync('/etc/passwd', path.join(repo, 'leak.js'));

    const res = await call('extract_copyright_source_code', {
      source_dir: 'repo_mix',
      software_name: 'MixApp',
      version: 'V1.0',
      out_docx: 'out/mix_src.docx',
    });
    assert.equal(res.ok, true);
    assert.equal(res.files, 1, 'must extract only in-sandbox valid source file, ignoring binary and external symlink');
    const docText = execFileSync(pyExe, ['-c', 'import docx,sys; d=docx.Document(sys.argv[1]); print(chr(10).join(p.text for p in d.paragraphs))', path.join(sandbox.root, res.docx)], { encoding: 'utf8' });
    assert.equal(docText.includes('root:x:0:0'), false);
  });

  await runCase('W2C_S36_T3_short_project_under_60_pages_front_back_dedup', true, async () => {
    const repo = path.join(sandbox.root, 'repo_short');
    fs.mkdirSync(repo, { recursive: true });
    const lines = Array.from({ length: 120 }, (_, i) => `const v_${i} = ${i}; // unique line ${i}`);
    fs.writeFileSync(path.join(repo, 'main.js'), lines.join('\n') + '\n');
    const res = await call('extract_copyright_source_code', {
      source_dir: 'repo_short',
      software_name: 'ShortApp',
      version: 'V1.0',
      out_docx: 'out/short_src.docx',
    });
    assert.equal(res.ok, true);
    assert.ok(res.submitted_lines <= res.total_lines && res.submitted_lines > 0, 'short project must not duplicate lines');
    assert.equal(fs.existsSync(path.join(sandbox.root, res.docx)), true);
  });

  await runCase('W2C_S36_T4_xml_control_chars_in_source_comments', true, async () => {
    const repo = path.join(sandbox.root, 'repo_ctrl');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'ctrl.py'), 'def clean():\n    # comment with \x01 \x0b \x0c control\n    return 1\n');
    const sRes = await call('extract_copyright_source_code', {
      source_dir: 'repo_ctrl',
      software_name: 'CtrlApp',
      version: 'V1.0',
      out_docx: 'out/ctrl_src.docx',
    });
    assert.equal(sRes.ok, true);

    const mRes = await call('generate_copyright_manual_docx', {
      software_name: 'CtrlApp',
      version: 'V1.0',
      sections: [{ heading: '系统概述\x0b', paragraphs: ['包含控制字符\x00\x0b\x0c的正文内容。'] }],
      out_docx: 'out/ctrl_manual.docx',
    });
    assert.equal(mRes.ok, true);
    assert.equal(fs.existsSync(path.join(sandbox.root, mRes.docx)), true);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cn-softcopyright-packager', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
