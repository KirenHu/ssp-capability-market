#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-treesitter-delta';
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

  await run('T11_1_ts_syntax_error_and_unsupported_ext', true, async () => {
    const res = await call('ast_complexity_analyze', {
      files: [
        { path: 'broken.ts', content: 'function bad( { return ;;' },
        { path: 'main.rs', content: 'fn main() {}' },
      ],
    });
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].status, 'not_analyzed');
    assert.equal(res.results[0].reason, 'parse_error');
    assert.equal(res.results[1].status, 'unsupported');
  });

  await run('T11_2_ts_mutual_recursion_and_nesting_delta', true, async () => {
    const beforeTs = 'export function calc(x: number) { return x + 1; }\n';
    const afterTs = [
      'export function calc(x: number) {',
      '  if (x > 0 && x < 100) {',
      '    for (let i = 0; i < x; i++) {',
      '      if (i % 2 === 0 || i % 3 === 0) return i;',
      '    }',
      '  }',
      '  return 0;',
      '}',
      'export function isEven(n: number): boolean { return n === 0 ? true : isOdd(n - 1); }',
      'export function isOdd(n: number): boolean { return n === 0 ? false : isEven(n - 1); }',
    ].join('\n');
    const pyRec = [
      'def is_even(n):',
      '    if n == 0:',
      '        return True',
      '    return is_odd(n - 1)',
      '',
      'def is_odd(n):',
      '    if n == 0:',
      '        return False',
      '    return is_even(n - 1)',
    ].join('\n');

    const analyzed = await call('ast_complexity_analyze', {
      files: [
        { path: 'rec.ts', content: afterTs },
        { path: 'rec.py', content: pyRec },
      ],
    });
    assert.equal(analyzed.results[0].status, 'ok');
    assert.equal(analyzed.results[1].status, 'ok');
    const tsRecScopes = analyzed.results[0].scopes.filter((s) => s.name === 'isEven' || s.name === 'isOdd');
    assert.equal(tsRecScopes.length, 2);
    assert.ok(tsRecScopes.every((s) => s.recursion && (s.recursion.direct === true || (s.recursion.cycle_members || []).length >= 2)), 'TS mutual recursion marked');
    const pyRecScopes = analyzed.results[1].scopes.filter((s) => s.name === 'is_even' || s.name === 'is_odd');
    assert.equal(pyRecScopes.length, 2);

    const delta = await call('ast_complexity_delta', {
      before_files: [{ path: 'calc.ts', content: beforeTs }],
      after_files: [{ path: 'calc.ts', content: afterTs }],
    });
    assert.ok(delta.summary.max_cyclomatic_delta > 0, 'Must detect positive cyclomatic complexity delta');
  });

  await run('T11_3_ts_path_traversal_file_read', true, async () => {
    await assert.rejects(
      () => call('ast_complexity_analyze', { files: [{ path: '../../etc/passwd' }] }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('ast_complexity_analyze', { dir_path: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-treesitter-complexity-delta', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
