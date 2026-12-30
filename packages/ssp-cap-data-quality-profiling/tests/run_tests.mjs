#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-data-quality-profiling
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { detectCsvDelimiter, parseLocaleNumber } from '../src/core/v2-locale-parser.js';
import { compileUserRegex, MAX_REGEX_PATTERN_LENGTH } from '../src/core/regex.js';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-dq-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  async function runCase(name, dirty, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 });
    } catch (err) {
      results.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: err?.message || String(err) });
    }
  }

  // T1: UTF-8 BOM + semicolon-delimited CSV + EU decimals & Chinese units + clean/verify roundtrip
  await runCase('T1_utf8_bom_eu_locale_and_semicolon_csv', true, async () => {
    const csv = '\ufeffid;amount;region\n1;€1.234,56;EU\n2;¥2.5万;CN\n3;;CN\n4;-0.01;US\n1;€1.234,56;EU\n';
    fs.writeFileSync(sandbox.resolve('eu_bom.csv'), csv, 'utf8');

    assert.equal(detectCsvDelimiter(csv), ';', 'Must detect semicolon delimiter');
    assert.equal(parseLocaleNumber('€1.234,56', 'eu'), 1234.56);
    assert.equal(parseLocaleNumber('¥2.5万', 'zh'), 25000);
    assert.equal(parseLocaleNumber('', 'us'), null, 'Missing cell must return null, not 0');
    assert.equal(parseLocaleNumber('N/A', 'us'), null);
    assert.equal(parseLocaleNumber('-0.01', 'us'), -0.01);

    const prof = await call('profile_dataset', { input_path: 'eu_bom.csv', out_report_path: 'out/profile.json' });
    assert.equal(prof.row_count, 5);
    assert.equal(prof.columns[0].name, 'id', 'UTF-8 BOM must be stripped from first column header');
    assert.equal(prof.duplicate_rows, 1);

    const cleaned = await call('clean_dataset', {
      input_path: 'eu_bom.csv',
      rules: [{ rule: 'dedupe', columns: ['id'] }, { rule: 'trim', columns: ['region'] }],
      output_path: 'out/cleaned.csv',
    });
    assert.equal(cleaned.rows_in, 5);
    assert.equal(cleaned.rows_out, 4);
    assert.ok(fs.existsSync(sandbox.resolve('out/cleaned.csv')));
  });

  // T2: ReDoS catastrophic backtracking regex guard
  await runCase('T2_redos_regex_injection_guard', true, async () => {
    const t0 = Date.now();
    assert.throws(() => compileUserRegex('(a+)+$'), /ReDoS|nested|unsafe|backtrack|regex/i);
    assert.throws(() => compileUserRegex('a'.repeat(MAX_REGEX_PATTERN_LENGTH + 10)), /cap|length|512/i);
    assert.ok(Date.now() - t0 < 200, 'ReDoS rejection must complete promptly (<200ms)');

    fs.writeFileSync(sandbox.resolve('simple.csv'), 'id,code\n1,aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!\n', 'utf8');
    await assert.rejects(
      () => call('verify_dataset_contract', {
        input_path: 'simple.csv',
        expectations: [{ rule: 'regex', column: 'code', pattern: '(a+)+$' }],
      }),
      /ReDoS|nested|unsafe|regex/i
    );
  });

  // T3: Unclosed quote CSV + corrupt truncated .csv.gz + .xlsx delegation guard
  await runCase('T3_malformed_csv_unclosed_quote_and_gzip_bomb', true, async () => {
    fs.writeFileSync(sandbox.resolve('unclosed.csv'), 'id,note\n1,"unclosed', 'utf8');
    await assert.rejects(() => call('profile_dataset', { input_path: 'unclosed.csv' }), /quote|malformed|unterminated/i);

    fs.writeFileSync(sandbox.resolve('corrupt.csv.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]));
    await assert.rejects(() => call('profile_dataset', { input_path: 'corrupt.csv.gz' }), /gzip|malformed/i);

    fs.writeFileSync(sandbox.resolve('sheet.xlsx'), Buffer.from('PK\x03\x04fake'));
    await assert.rejects(() => call('profile_dataset', { input_path: 'sheet.xlsx' }), /ssp-cap-xlsx-native-engine|unsupported/i);
  });

  // T4: Symlink and path traversal escape
  await runCase('T4_symlink_and_path_traversal_escape', true, async () => {
    await assert.rejects(
      () => call('profile_dataset', { input_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('clean_dataset', { input_path: 'eu_bom.csv', rules: [{ rule: 'trim' }], output_path: '../outside.csv' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    fs.symlinkSync('/etc/passwd', sandbox.resolve('escape_link.csv'));
    await assert.rejects(
      () => call('profile_dataset', { input_path: 'escape_link.csv' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-data-quality-profiling',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
