#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-att-test-'));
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

  await runCase('W2C_S34_T1_symlink_export_escape_blocked', true, async () => {
    const expDir = path.join(sandbox.root, 'exports');
    fs.mkdirSync(expDir, { recursive: true });
    const outsideTarget = '/tmp/ssp_outside_att_' + process.pid + '.csv';
    fs.rmSync(outsideTarget, { force: true });
    const symlinkFile = path.join(expDir, 'attendance-2026-06-22-2026-06-22.csv');
    fs.symlinkSync(outsideTarget, symlinkFile);

    const csv = 'employee,date,clock_in,clock_out,break_minutes\n张伟,2026-06-22,09:00,18:00,60\n';
    await assert.rejects(
      () => call('audit_attendance_overtime', { csv_text: csv, export_dir: 'exports' }),
      /符号链接|E_ATT_PATH_INVALID|E_SANDBOX_VIOLATION/
    );
    assert.equal(fs.existsSync(outsideTarget), false, 'outside symlink target must NEVER be created');
  });

  await runCase('W2C_S34_T2_cross_midnight_and_missing_punch', true, async () => {
    const csv = [
      'employee,date,clock_in,clock_out,break_minutes',
      '夜班员工,2026-06-22,22:00,次日 05:30,30',
      '缺卡员工,2026-06-22,09:00,,60',
    ].join('\n');
    const res = await call('audit_attendance_overtime', { csv_text: csv });
    assert.equal(res.ok, true);
    const nightEmp = res.employees.find((e) => e.employee === '夜班员工');
    assert.equal(nightEmp.days[0].cross_midnight, true);
    assert.equal(nightEmp.days[0].worked_minutes, 420);
    const missEmp = res.employees.find((e) => e.employee === '缺卡员工');
    assert.equal(missEmp.days[0].status, 'missing_punch');

    // Duplicate (employee, date) must fail explicitly
    const dupCsv = 'employee,date,clock_in,clock_out,break_minutes\n张三,2026-06-22,09:00,18:00,60\n张三,2026-06-22,09:05,18:00,60\n';
    await assert.rejects(() => call('audit_attendance_overtime', { csv_text: dupCsv }), /E_ATT_CSV_ROW|重复/);
  });

  await runCase('W2C_S34_T3_statutory_36h_monthly_cap_breach', true, async () => {
    const workdays = [
      '2026-06-01','2026-06-02','2026-06-03','2026-06-04','2026-06-05',
      '2026-06-08','2026-06-09','2026-06-10','2026-06-11','2026-06-12',
      '2026-06-15','2026-06-16','2026-06-17','2026-06-18','2026-06-19',
    ];
    // 09:00 to 21:30 with 60m break = 11.5h worked = 3.5h overtime per day * 15 days = 52.5h monthly!
    const bomCsv = '\uFEFF员工,日期,上班时间,下班时间,休息分钟\n' +
      workdays.map((d) => `王加班,${d},09:00,21:30,60`).join('\n') + '\n';
    const res = await call('audit_attendance_overtime', { csv_text: bomCsv });
    assert.equal(res.ok, true);
    const issueStr = JSON.stringify(res);
    assert.match(issueStr, /E_ATT_OVER_LIMIT/);
    assert.ok(res.employees[0].over_limit_days >= 15, 'must flag daily >3h violations');
    assert.ok(res.employees[0].over_limit_months >= 1, 'must flag monthly >36h statutory cap breach');

    const cap = await call('check_statutory_overtime_cap', { records: [{ employee: '王加班', monthly_overtime_hours: 52.5 }] });
    assert.equal(cap.all_passed, false);
  });

  await runCase('W2C_S34_T4_csv_formula_injection_and_path_traversal_input', true, async () => {
    await assert.rejects(
      () => call('audit_attendance_overtime', { csv_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const csv = "employee,date,clock_in,clock_out,break_minutes\n=CMD|' /C calc'!A0,2026-06-22,09:00,18:00,60\n";
    const res = await call('audit_attendance_overtime', { csv_text: csv, export_dir: 'safe_exports' });
    assert.equal(res.ok, true);
    const expText = fs.readFileSync(path.join(sandbox.root, res.exported.path), 'utf8');
    assert.ok(expText.includes("'=CMD"), 'formula-leading employee name must be neutralized in exported CSV');
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-attendance-overtime-audit', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
