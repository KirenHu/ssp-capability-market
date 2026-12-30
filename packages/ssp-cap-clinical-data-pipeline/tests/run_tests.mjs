#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, resolvePythonBin } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-clinical';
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

  await run('W2C_S65_T1_missing_or_short_medpipe_salt_fails_closed', true, async () => {
    const orig = process.env.MEDPIPE_SALT;
    delete process.env.MEDPIPE_SALT;
    try {
      await assert.rejects(() => call('run_clinical_data_pipeline', { use_synthetic_sample: true }), /MEDPIPE_SALT_REQUIRED/);
      await assert.rejects(() => call('run_clinical_data_pipeline', { use_synthetic_sample: true, salt: 'short' }), /MEDPIPE_SALT_REQUIRED/);
      assert.equal(fs.existsSync(path.join(sandbox.root, '.pseudonym_salt')), false, 'Fallback .pseudonym_salt must NEVER be created');
    } finally {
      if (orig !== undefined) process.env.MEDPIPE_SALT = orig;
    }
  });

  await run('W2C_S65_T2_phi_masking_and_quarantine_deidentified', true, async () => {
    const csv = [
      'patient_id,name,gender,birth_date,id_card,phone,address,visit_date,department,diagnosis',
      'PAT-RAW-001,张伟明,男,1990-01-01,11010519491231002X,13812345678,北京市海淀区中关村大街1号,2026-03-01,心内科,高血压',
      'PAT-RAW-002,李秀英,女,1985-05-05,110101198505051230,13987654321,上海市浦东新区张江路99号,2026-03-02,呼吸科,肺炎',
    ].join('\n');
    fs.writeFileSync(path.join(sandbox.root, 'patients.csv'), csv, 'utf8');
    const res = await call('run_clinical_data_pipeline', { input_path: 'patients.csv', salt: 'tenant-secret-salt-0123456789abcdef' });
    assert.ok(res.status === 'succeeded' || res.status === 'completed');
    const allTexts = res.output_files.map((rel) => fs.readFileSync(sandbox.resolve(rel), 'utf8')).join('\n');
    assert.ok(!allTexts.includes('PAT-RAW-001'), 'Raw patient_id must be pseudonymized');
    assert.ok(!allTexts.includes('PAT-RAW-002'), 'Quarantined patient_id must be pseudonymized');
    assert.ok(!allTexts.includes('13812345678'), 'Raw phone must be masked');
    assert.ok(!allTexts.includes('11010519491231002X'), 'Raw ID card must be masked');
    assert.ok(!allTexts.includes('张伟明'), 'Raw name must be masked');
    const store = await call('query_governed_clinical_store', { job_id: res.job_id });
    assert.ok(store.total_rows >= 1);
    assert.ok(!JSON.stringify(store).includes('PAT-RAW-001'));
  });

  await run('W2C_S65_T3_csv_formula_injection_in_diagnosis_neutralized', true, async () => {
    const csv = [
      'patient_id,name,gender,birth_date,visit_date,department,diagnosis,address',
      'PAT-FORM-01,王强,男,1992-02-02,2026-03-03,内科,"=HYPERLINK(""http://evil"",""click"")",北京市朝阳区建国路8号',
    ].join('\n');
    fs.writeFileSync(path.join(sandbox.root, 'formula.csv'), csv, 'utf8');
    const res = await call('run_clinical_data_pipeline', { input_path: 'formula.csv', salt: 'tenant-secret-salt-0123456789abcdef' });
    const govFile = res.output_files.find((f) => f.endsWith('governed_records.csv'));
    const govCsv = fs.readFileSync(sandbox.resolve(govFile), 'utf8');
    assert.ok(govCsv.includes("'=HYPERLINK"), 'Formula prefix in diagnosis must be neutralized');
  });

  await run('W2C_S65_T4_xlsx_ingest_and_input_path_traversal_blocked', true, async () => {
    const pyBin = resolvePythonBin(opts.python);
    const xlsxPath = path.join(sandbox.root, 'clinical.xlsx');
    const gen = spawnSync(pyBin, ['-c', `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.append(['patient_id','name','gender','birth_date','visit_date','department','diagnosis'])
for i in range(5):
    ws.append([f'PX-{i}', f'患者{i}', '男', '1990-01-01', '2026-03-01', '心内科', '高血压'])
wb.save(sys.argv[1])
`, xlsxPath], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const res = await call('run_clinical_data_pipeline', { input_path: 'clinical.xlsx', salt: 'tenant-secret-salt-0123456789abcdef' });
    assert.ok(res.status === 'succeeded' || res.status === 'completed');
    const store = await call('query_governed_clinical_store', { job_id: res.job_id });
    assert.equal(store.records_preview.length, 5);
    await assert.rejects(() => call('run_clinical_data_pipeline', { input_path: '../../etc/passwd', salt: 'tenant-secret-salt-0123456789abcdef' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-clinical-data-pipeline', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
