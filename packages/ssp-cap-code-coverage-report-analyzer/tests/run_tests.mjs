#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-cov-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('T04_1_cov_cobertura_reversed_attrs_and_single_quotes', true, async () => {
    const xml = `<coverage><packages><package><classes><class name='Foo' filename='src/foo.py'><lines><line hits="0" number="10"/><line number='11' hits='2'/></lines></class></classes></package></packages></coverage>`;
    fs.writeFileSync(path.join(sandbox.root, 'cobertura.xml'), xml);
    const res = await call('coverage_report_summary', { report_path: 'cobertura.xml' });
    assert.equal(res.fileCount, 1);
    assert.equal(res.linePercent, 50);
    assert.equal(res.coveredLines, 1);
    assert.equal(res.totalLines, 2);
  });

  await runCase('T04_2_cov_go_cover_multiline_span_expansion', true, async () => {
    const goCov = 'mode: set\npkg/app.go:10.2,15.8 4 0\npkg/app.go:20.1,20.12 1 3\n';
    fs.writeFileSync(path.join(sandbox.root, 'cover.out'), goCov);
    const gaps = await call('coverage_file_gaps', { report_path: 'cover.out', file: 'pkg/app.go' });
    assert.deepEqual(gaps.uncoveredRanges, [{ start: 10, end: 15 }]);
    assert.equal(gaps.uncoveredLineCount, 6);
    assert.equal(gaps.coveredLines, 1);
    assert.equal(gaps.totalLines, 7);
  });

  await runCase('T04_3_cov_malformed_json_and_zero_lines_divzero', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'bad.json'), '{bad');
    await assert.rejects(() => call('coverage_report_summary', { report_path: 'bad.json' }), /JSON/);

    fs.writeFileSync(path.join(sandbox.root, 'empty.lcov'), 'SF:empty.js\nend_of_record\n');
    const res = await call('coverage_report_summary', { report_path: 'empty.lcov', format: 'lcov' });
    assert.equal(res.linePercent, 0);
    assert.equal(Number.isNaN(res.linePercent), false);
    assert.equal(res.files[0].linePercent, 0);
  });

  await runCase('T04_4_cov_path_traversal_and_ambiguous_file_match', true, async () => {
    await assert.rejects(
      () => call('coverage_report_summary', { report_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const ambig = 'SF:src/a/index.js\nDA:1,0\nend_of_record\nSF:src/b/index.js\nDA:1,1\nend_of_record\n';
    fs.writeFileSync(path.join(sandbox.root, 'ambig.lcov'), ambig);
    await assert.rejects(
      () => call('coverage_file_gaps', { report_path: 'ambig.lcov', file: 'index.js' }),
      (e) => /Ambiguous/.test(e.message) && e.message.includes('src/a/index.js') && e.message.includes('src/b/index.js')
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-code-coverage-report-analyzer', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
