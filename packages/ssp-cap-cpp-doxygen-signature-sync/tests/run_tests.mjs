#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-cpp-doxygen';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });

  const cases = [];
  const run = async (name, dirty, fn) => {
    const t0 = Date.now();
    try { await fn(); cases.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 }); }
    catch (e) { cases.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: e?.message || String(e) }); }
  };

  await run('W2C_S51_T1_complex_templates_and_param_drift_detected', true, async () => {
    const cpp = [
      '/**',
      ' * @brief Compute scaled result.',
      ' * @param old_name legacy param',
      ' */',
      'template<typename T, size_t N>',
      '[[nodiscard]] constexpr auto foo(const std::vector<T>& items, int scale = 1) noexcept -> T {',
      '  return items[0];',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(sandbox.root, 'tmpl.hpp'), cpp, 'utf8');
    const parsed = await call('parse_cpp_function_signatures', { file_path: 'tmpl.hpp' });
    assert.equal(parsed.functions.length, 1);
    const fn = parsed.functions[0];
    assert.equal(fn.name, 'foo');
    assert.deepEqual(fn.params.map((p) => p.name), ['items', 'scale']);
    assert.deepEqual(fn.template_params, ['T', 'N']);

    const audit = await call('audit_and_generate_doxygen', { target_path: 'tmpl.hpp', mode: 'check' });
    assert.equal(audit.files_checked, 1);
    assert.ok(audit.drift_issues.length >= 1);
    const missingStr = JSON.stringify(audit.drift_issues[0]);
    assert.ok(missingStr.includes('old_name'), 'Must flag stale @param old_name');
    assert.ok(missingStr.includes('items'), 'Must flag missing @param items');
    assert.ok(missingStr.includes('@tparam T'), 'Must flag missing @tparam T');
  });

  await run('W2C_S51_T2_syntax_broken_cpp_and_binary_file', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'broken.hpp'), Buffer.concat([
      Buffer.from('// comment '), Buffer.from([0x80, 0xff, 0xb2, 0xe2]), Buffer.from('\nvoid broken(int a, {\n')
    ]));
    const res = await call('parse_cpp_function_signatures', { file_path: 'broken.hpp' });
    assert.ok(Array.isArray(res.functions));
  });

  await run('W2C_S51_T3_symlink_escape_during_dir_walk_blocked', true, async () => {
    const dir = path.join(sandbox.root, 'src_sym');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ok.hpp'), 'int add(int a, int b) { return a + b; }\n', 'utf8');
    fs.symlinkSync('/etc/passwd', path.join(dir, 'leak.hpp'));
    const audit = await call('audit_and_generate_doxygen', { target_path: 'src_sym', mode: 'check' });
    assert.equal(audit.files_checked, 1, 'Escaping symlink must be skipped');
    await assert.rejects(() => call('audit_and_generate_doxygen', { target_path: '../../etc' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  await run('W2C_S51_T4_empty_file_and_macro_only_header', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'empty.hpp'), '', 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'macro.hpp'), '#pragma once\n#define FOO 42\n', 'utf8');
    const r1 = await call('parse_cpp_function_signatures', { file_path: 'empty.hpp' });
    const r2 = await call('parse_cpp_function_signatures', { file_path: 'macro.hpp' });
    assert.deepEqual(r1.functions, []);
    assert.deepEqual(r2.functions, []);
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cpp-doxygen-signature-sync', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
