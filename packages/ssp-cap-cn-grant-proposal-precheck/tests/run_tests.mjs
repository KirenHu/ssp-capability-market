#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-grant';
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

  await run('W2C_S66_T1_mixed_budget_units_rejected_cleanly', true, async () => {
    await assert.rejects(
      () => call('audit_grant_budget_and_crosscheck', { budget_text: '设备费：30 万元\n劳务费：50000 元' }),
      (e) => e.name === 'GrantError' && e.code === 'INVALID_INPUT'
    );
  });

  await run('W2C_S66_T2_crossdoc_budget_mismatch_and_pii_id_card', true, async () => {
    const proposal = '# 立项依据\n项目总经费为 50 万元。待补充 TODO。\n申请人身份证号：110101199001011234。\n';
    const chk = await call('audit_grant_proposal_checklist', { proposal_text: proposal, include_sarif: true });
    assert.equal(chk.pii_clean, false);
    assert.ok(chk.warnings.includes('unredacted_id_card_in_proposal'));
    assert.equal(chk.sarif.runs[0].tool.driver.name, 'cn-grant-proposal-precheck');

    const cross = await call('audit_grant_budget_and_crosscheck', {
      budget: { items: [{ category: '设备费', amount: 40 }, { category: '业务费', amount: 20 }], totalDirect: 60, total: 60, unit: '万元' },
      proposal_text: proposal,
    });
    assert.ok(JSON.stringify(cross.crosschecks).includes('50') || cross.crosschecks.length >= 1, 'Must flag 50 vs 60 crossdoc mismatch');
  });

  await run('W2C_S66_T3_materials_pack_symlink_escape_skipped', true, async () => {
    const pdir = path.join(sandbox.root, 'pack1');
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, '预算表.xlsx'), 'dummy-budget', 'utf8');
    fs.writeFileSync(path.join(pdir, '伦理批件.pdf'), 'dummy-ethics', 'utf8');
    fs.symlinkSync('/etc/passwd', path.join(pdir, '附件_secret.txt'));
    const res = await call('audit_grant_budget_and_crosscheck', {
      budget: { items: [{ category: '设备费', amount: 10 }], totalDirect: 10, total: 10 },
      pack_dir: 'pack1',
      hash_files: true,
    });
    const names = (res.materials.entries || []).map((e) => e.relative || e.path || e.name);
    assert.equal(names.length, 2, 'Escaping symlink must NOT be hashed or listed');
    assert.ok(!JSON.stringify(res.materials).includes('附件_secret.txt'));
    await assert.rejects(() => call('audit_grant_budget_and_crosscheck', { budget: { items: [] }, pack_dir: '../../etc' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  await run('W2C_S66_T4_lump_sum_empty_items_and_policy_missing_asof', true, async () => {
    const ls = await call('audit_grant_budget_and_crosscheck', { budget: { fundingMode: 'lump-sum', items: [], total: 30 } });
    assert.ok(ls.budget_result);
    await assert.rejects(
      () => call('audit_grant_budget_and_crosscheck', {
        budget: { items: [{ category: '设备费', amount: 10 }], policy: { indirectRatioMaxPercent: 30 } },
      }),
      /asOf|日期/i
    );
    const elig = await call('generate_grant_eligibility_questionnaire', { facts: {} });
    assert.ok(Array.isArray(elig.questions) && elig.questions.length > 0);
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-cn-grant-proposal-precheck', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
