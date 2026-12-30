#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-xbrl';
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

  await run('T33_1_xbrl_mixed_currency_unit_mismatch_warning', true, async () => {
    const res = await call('xbrl_check_identities', {
      facts_doc: {
        entity: 'ACME',
        period: '2025-FY',
        facts: [
          { concept: 'us-gaap:Assets', value: 1000, unit: 'USD' },
          { concept: 'us-gaap:Liabilities', value: 600, unit: 'CNY' },
          { concept: 'us-gaap:StockholdersEquity', value: 400, unit: 'CNY' },
        ],
      },
    });
    assert.ok(res.unitWarnings.length >= 1, 'Must flag mixed USD/CNY currency warning');

    const diff = await call('xbrl_diff_restatement', {
      before_doc: { entity: 'ACME', period: '2024', facts: [{ concept: 'Revenue', value: 500, unit: 'USD' }] },
      after_doc: { entity: 'ACME', period: '2024-R', facts: [{ concept: 'Revenue', value: 500, unit: 'CNY' }] },
    });
    assert.ok(diff.unitWarnings.length === 1 && diff.unitWarnings[0].code === 'UNIT_CHANGED');
  });

  await run('T33_2_xbrl_zero_before_pct_and_duplicate_concept_reject', true, async () => {
    const diff = await call('xbrl_diff_restatement', {
      before_doc: { entity: 'ACME', period: '2024', facts: [{ concept: 'NetIncome', value: 0, unit: 'USD' }] },
      after_doc: { entity: 'ACME', period: '2024-R', facts: [{ concept: 'NetIncome', value: 50, unit: 'USD' }] },
    });
    assert.equal(diff.changed.length, 1);
    assert.equal(diff.changed[0].delta, 50);
    assert.equal(diff.changed[0].pct, null);

    await assert.rejects(
      () => call('xbrl_check_identities', {
        facts_doc: {
          entity: 'ACME',
          period: '2025',
          facts: [
            { concept: 'us-gaap:Assets', value: 100 },
            { concept: 'assets', value: 100 },
          ],
        },
      }),
      (e) => e.name === 'XbrlError'
    );
  });

  await run('T33_3_xbrl_cas_chinese_aliases_missing_role_and_traversal', true, async () => {
    const okCas = await call('xbrl_check_identities', {
      facts_doc: {
        entity: '示例股份',
        period: '2025',
        facts: [
          { concept: '资产总计', value: 1000, unit: 'CNY' },
          { concept: '负债合计', value: 400, unit: 'CNY' },
          { concept: '所有者权益合计', value: 600, unit: 'CNY' },
        ],
      },
    });
    assert.equal(okCas.balanceSheet.ok, true);

    const missCas = await call('xbrl_check_identities', {
      facts_doc: {
        entity: '示例股份',
        period: '2025',
        facts: [
          { concept: '资产总计', value: 1000, unit: 'CNY' },
          { concept: '负债合计', value: 400, unit: 'CNY' },
        ],
      },
    });
    assert.equal(missCas.balanceSheet.ok, false);
    assert.equal(missCas.balanceSheet.lhs, null);
    assert.ok(missCas.balanceSheet.missing.includes('equity'));

    await assert.rejects(() => call('xbrl_check_identities', { facts_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-xbrl-fact-reconcile', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
