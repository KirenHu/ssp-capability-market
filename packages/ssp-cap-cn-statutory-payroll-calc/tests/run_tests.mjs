#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-cn-statutory-payroll-calc
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-payroll-tests';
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

  // T1: Critical upstream housing-fund double-deduction regression
  await runCase('T1_housing_fund_no_double_deduction_invariant', true, async () => {
    const res = await call('compute_employee_payroll', {
      city: '北京',
      contract_salary: 20000,
      months: 1,
      employee_name: '张三',
    });
    assert.equal(res.gross, 20000);
    assert.equal(res.social.insurance_per_total, 2103); // 1600 + 403 + 100
    assert.equal(res.social.fund_per_amt, 2400); // 20000 * 12%
    assert.equal(res.social.combined_per_total, 4503); // NOT 6903!
    assert.equal(res.iit.cum_taxable, 10497); // 20000 - 5000 - 2103 - 2400
    assert.equal(res.iit.this_tax, 314.91);
    assert.equal(res.net, 15182.09); // 20000 - 4503 - 314.91
    // Employer: pension 3200 + medical 1800 + unemp 100 + injury 80 = 5180; fund = 2400; total = 27580
    assert.equal(res.social.insurance_emp_total, 5180);
    assert.equal(res.social.fund_emp_amt, 2400);
    assert.equal(res.social.combined_emp_total, 7580);
    assert.equal(res.company_cost.total, 27580);
    assert.equal(res.validation.ok, true);
  });

  // T2: YTD IIT bracket jump boundary (36000 vs 36000.01) & negative salary rejection
  await runCase('T2_iit_bracket_jump_and_negative_salary', true, async () => {
    const at36k = await call('calc_cumulative_iit', {
      cum_income: 41000, cum_social_per: 0, cum_fund_per: 0, cum_special: 0, months: 1, already_withheld: 0,
    });
    assert.equal(at36k.cum_taxable, 36000);
    assert.equal(at36k.rate, 0.03);
    assert.equal(at36k.cum_tax, 1080);

    const over36k = await call('calc_cumulative_iit', {
      cum_income: 41000.01, cum_social_per: 0, cum_fund_per: 0, cum_special: 0, months: 1, already_withheld: 0,
    });
    assert.equal(over36k.cum_taxable, 36000.01);
    assert.equal(over36k.rate, 0.10);
    assert.ok(Math.abs(over36k.cum_tax - 1080) <= 0.01, `Tax jump at 36000 must be continuous: ${over36k.cum_tax}`);

    await assert.rejects(() => call('compute_employee_payroll', { city: '北京', contract_salary: -5000 }), /non-negative/i);
    await assert.rejects(() => call('calc_social_insurance', { city: '北京', base: -100 }), /non-negative/i);
  });

  // T3: safeEval divide-by-zero, RCE injection, unmatched parens, and unary minus
  await runCase('T3_safe_eval_div_zero_rce_and_unary_minus', true, async () => {
    await assert.rejects(
      () => call('compute_employee_payroll', { city: '北京', contract_salary: 10000, perf_formula: 'base / 0' }),
      /除数不能为零/
    );
    await assert.rejects(
      () => call('compute_employee_payroll', { city: '北京', contract_salary: 10000, perf_formula: 'process.exit(1)' }),
      /非法|不允许/
    );
    await assert.rejects(
      () => call('compute_employee_payroll', { city: '北京', contract_salary: 10000, perf_formula: '(base * 0.2' }),
      /括号不匹配/
    );
    // Valid unary negative expression: -100 + base * 0.1 (base=4000 -> -100 + 400 = 300)
    const unaryOk = await call('compute_employee_payroll', {
      city: '北京',
      contract_salary: 10000,
      perf_formula: '-100 + base * 0.1',
    });
    assert.equal(unaryOk.performance, 300);
    assert.equal(unaryOk.validation.ok, true);
  });

  // T4: Payslip CSV formula injection + read-only /pkg isolation + traversal rejection
  await runCase('T4_payslip_csv_formula_injection_and_readonly_pkg_isolation', true, async () => {
    const res = await call('compute_employee_payroll', {
      city: '上海',
      contract_salary: 18000,
      employee_name: '=CMD|\' /C calc\'!A0,Jr',
      out_payslip_path: 'payslips/emp1.csv',
    });
    const csvText = fs.readFileSync(sandbox.resolve('payslips/emp1.csv'), 'utf8');
    assert.ok(csvText.includes(`"'=CMD|' /C calc'!A0,Jr"`), 'Formula prefix and comma must be neutralized & RFC4180 quoted');

    // Save tenant profile inside --data (container /pkg is read-only!)
    const saveRes = await call('manage_payroll_profile', {
      action: 'save_profile',
      profile: { company: '租户A科技', city: '深圳', salary_split: { base: 0.5, post: 0.3, perf: 0.2 }, injury_rate: 0.004 },
    });
    assert.equal(saveRes.ok, true);
    assert.ok(fs.existsSync(sandbox.resolve('company_profile.json')));

    const loaded = await call('manage_payroll_profile', { action: 'load_profile' });
    assert.equal(loaded.data.company, '租户A科技');

    await assert.rejects(
      () => call('manage_payroll_profile', { action: 'save_profile', profile_path: '../../etc/pwn.json', profile: {} }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-cn-statutory-payroll-calc',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
