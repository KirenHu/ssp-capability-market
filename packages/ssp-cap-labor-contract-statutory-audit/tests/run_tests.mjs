#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  // W2C_S35_T1: Art. 19 <3m => 0 probation tier
  await runCase('W2C_S35_T1_short_term_zero_probation_art19', true, async () => {
    const res = await tools.get('verify_probation_and_wage_floor').handler(
      { term_months: 2, probation_months: 1, base_salary: '10000.00', probation_salary: '8500.00' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.max_allowed_probation_months, 0);
    assert.equal(res.probation_compliant, false);
    assert.equal(res.compliant, false);
  });

  // W2C_S35_T2: exact 80% floor minus 1 cent & invalid salary string
  await runCase('W2C_S35_T2_subcent_salary_precision_and_80pct_boundary', true, async () => {
    const res = await tools.get('verify_probation_and_wage_floor').handler(
      { term_months: 12, probation_months: 1, base_salary: '10000.01', probation_salary: '8000.00' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.probation_wage_compliant, false, '8000.00 is below 80% of 10000.01');
    await assert.rejects(
      () => tools.get('verify_probation_and_wage_floor').handler(
        { term_months: 12, probation_months: 1, base_salary: 'abc', probation_salary: '8000.00' },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err.code === 'E_LABOR_SALARY_INVALID'
    );
  });

  // W2C_S35_T3: inverted contract span, empty employee name, unsigned > 30 days
  await runCase('W2C_S35_T3_missing_dates_and_inverted_contract_span', true, async () => {
    const csv = [
      'employee,position,start_date,end_date,probation_months,base_salary,probation_salary,signed_date',
      '张三,开发,2026-06-01,2026-01-01,1,10000,9000,2026-06-01',
      ',测试,2026-01-01,2027-01-01,1,8000,7000,',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(sandbox.root, 'dirty_emp.csv'), csv, 'utf8');
    const res = await tools.get('audit_labor_contracts_batch').handler(
      { csv_path: 'dirty_emp.csv', as_of_date: '2026-07-01' },
      { dataDir: sandbox.root, sandbox }
    );
    const codes = new Set(res.issues.map((i) => i.code));
    assert.ok(codes.has('CONTRACT_DATE_ORDER'), 'Must flag inverted contract dates');
    assert.ok(codes.has('MISSING_MANDATORY_FIELD'), 'Must flag blank employee name');
    assert.ok(codes.has('UNSIGNED_OVER_30_DAYS'), 'Must flag unsigned > 30 days');
  });

  // W2C_S35_T4: traversal & symlink escape blocked
  await runCase('W2C_S35_T4_symlink_path_escape_blocked', true, async () => {
    await assert.rejects(
      () => tools.get('audit_labor_contracts_batch').handler({ csv_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const linkPath = path.join(sandbox.root, 'escape_hosts.csv');
    fs.rmSync(linkPath, { force: true });
    fs.symlinkSync('/etc/hosts', linkPath);
    await assert.rejects(
      () => tools.get('audit_labor_contracts_batch').handler({ csv_path: 'escape_hosts.csv' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-labor-contract-statutory-audit', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
