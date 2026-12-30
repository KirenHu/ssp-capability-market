#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-exact-symbolic-finmath
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-finmath-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });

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

  // T1: Exact rational vs IEEE-754 + tax_included / tax_excluded roundtrip
  await runCase('T1_exact_rational_vs_ieee754_and_tax_roundtrip', true, async () => {
    const r = await call('evaluate_exact_math', {
      steps: [
        { name: 'a', expr: '0.1 + 0.2' },
        { name: 'inc', expr: 'tax_included(1000, 0.13)' },
        { name: 'exc', expr: 'tax_excluded(inc, 0.13)' },
      ],
      expr: 'exc',
    });
    assert.equal(r.ok, true, `Expected ok=true, got ${JSON.stringify(r)}`);
    assert.equal(r.value, '1000');
    const stepA = r.step_results.find((s) => s.name === 'a');
    assert.ok(stepA.v === '0.3' || stepA.v === '3/10', `Expected exact 0.3 / 3/10, got ${stepA.v}`);
    const stepInc = r.step_results.find((s) => s.name === 'inc');
    assert.equal(stepInc.v, '1130');
  });

  // T2: Multiple IRR sign changes + discount_factor(-1, 5) + pct_part(1, 0)
  await runCase('T2_multiple_irr_sign_changes_and_div_zero', true, async () => {
    const rIrr = await call('evaluate_exact_math', { expr: 'irr([-100, 230, -132])' });
    assert.equal(rIrr.ok, false, 'Multiple-IRR cashflow must refuse single ambiguous root');
    assert.ok(/irr_all|multiple|sign|根|多/i.test(rIrr.error || ''));

    const rDf = await call('evaluate_exact_math', { expr: 'discount_factor(-1, 5)' });
    assert.equal(rDf.ok, false);

    const rPct = await call('evaluate_exact_math', { expr: 'pct_part(1, 0)' });
    assert.equal(rPct.ok, false);
  });

  // T3: Adversarial Python RCE / sandbox escape injections
  await runCase('T3_python_code_injection_sandbox_escape', true, async () => {
    for (const payload of [
      "__import__('os').system('id')",
      "().__class__.__bases__[0].__subclasses__()",
      "open('/etc/passwd').read()",
    ]) {
      const r = await call('evaluate_exact_math', { expr: payload });
      assert.equal(r.ok, false, `Payload must be rejected by AST whitelist: ${payload}`);
    }
  });

  // T4: Chinese HR tax brackets & inverted social base
  await runCase('T4_hr_tax_brackets_and_social_base_inversion', true, async () => {
    const t0 = await call('evaluate_exact_math', { expr: '个税(0)' });
    assert.equal(t0.ok, true);
    assert.equal(t0.value, '0');
    const tNeg = await call('evaluate_exact_math', { expr: '个税(-500)' });
    assert.equal(tNeg.ok, true);
    assert.equal(tNeg.value, '0');
    const t3000 = await call('evaluate_exact_math', { expr: '个税(3000)' });
    assert.equal(t3000.ok, true);
    assert.equal(t3000.value, '90');
    const t300001 = await call('evaluate_exact_math', { expr: '个税(3000.01)' });
    assert.equal(t300001.ok, true);
    assert.equal(t300001.value, '90.001');

    const badBase = await call('evaluate_exact_math', { expr: '社保基数(10000, 20000, 5000)' });
    assert.equal(badBase.ok, false, 'Inverted social base (low > high) must raise ValueError');
  });

  // T5: DoS huge exponent 9**9**9 + history isolation inside --data + traversal rejection
  await runCase('T5_dos_huge_exponent_and_home_isolation', true, async () => {
    const start = Date.now();
    const rDos = await call('evaluate_exact_math', { expr: '9**9**9' });
    assert.equal(rDos.ok, false, '9**9**9 must be rejected by exponent limit');
    assert.ok(Date.now() - start < 5000, 'Exponent DoS rejection must return promptly');

    const hist = await call('query_calc_history', { limit: 10 });
    assert.ok(hist.entries.length >= 1, 'History must be recorded inside --data/history.jsonl');
    assert.ok(fs.existsSync(sandbox.resolve('history.jsonl')));

    await assert.rejects(
      () => call('query_calc_history', { history_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-exact-symbolic-finmath',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
