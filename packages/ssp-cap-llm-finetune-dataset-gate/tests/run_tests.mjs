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
  // T16_1: omitted pricing returns unknown (never 0); negative/NaN price throws invalid_price
  await runCase('T16_1_ft_unknown_price_never_zero_and_negative_reject', true, async () => {
    const res = await tools.get('finetune_cost_and_plan').handler(
      { action: 'cost', samples: 500, avg_tokens: 400, epochs: 3, pricing: null },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.tool, 'llm_finetune_gate');
    assert.equal(res.pricing.configured, false);
    assert.equal(res.status, 'unknown');
    assert.equal(res.range.recommended, null);
    await assert.rejects(
      () => tools.get('finetune_cost_and_plan').handler(
        { action: 'cost', samples: 500, avg_tokens: 400, epochs: 3, pricing: { pricePer1MTokens: -5 } },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err.code === 'invalid_price'
    );
    await assert.rejects(
      () => tools.get('finetune_cost_and_plan').handler(
        { action: 'cost', samples: 500, avg_tokens: 400, epochs: 3, pricing: { pricePer1MTokens: Number.NaN } },
        { dataDir: sandbox.root, sandbox }
      ),
      (err) => err.code === 'invalid_price'
    );
  });

  // T16_2: corrupt JSONL row, empty assistant output, >50% duplicate samples
  await runCase('T16_2_ft_corrupt_jsonl_and_duplicate_flood', true, async () => {
    const dupPath = path.join(sandbox.root, 'dup.jsonl');
    const lines = [
      JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }] }),
    ];
    for (let i = 0; i < 12; i++) {
      lines.push(JSON.stringify({ messages: [{ role: 'user', content: 'same prompt' }, { role: 'assistant', content: 'same answer' }] }));
    }
    fs.writeFileSync(dupPath, lines.join('\n') + '\n', 'utf8');
    const audit = await tools.get('finetune_dataset_audit').handler(
      { dataset_path: 'dup.jsonl' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(audit.ok, false);
    // Also test malformed JSONL line reports structured line-level parseErrors without crashing
    const badPath = path.join(sandbox.root, 'bad.jsonl');
    fs.writeFileSync(badPath, '{not valid json\n' + JSON.stringify({ messages: [{ role: 'user', content: 'ok' }, { role: 'assistant', content: 'ok' }] }) + '\n', 'utf8');
    const badAudit = await tools.get('finetune_dataset_audit').handler({ dataset_path: 'bad.jsonl' }, { dataDir: sandbox.root, sandbox });
    assert.equal(badAudit.ok, false);
    assert.ok(Array.isArray(badAudit.parseErrors) && badAudit.parseErrors.length >= 1, 'Must capture line-level parseErrors');
  });

  // T16_3: path traversal rejected + zero forbidden host tokens in gate output
  await runCase('T16_3_ft_path_traversal_and_clean_tool_name', true, async () => {
    await assert.rejects(
      () => tools.get('finetune_dataset_audit').handler({ dataset_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const gate = await tools.get('finetune_eval_gate').handler(
      { before_score: 70.0, after_score: 76.5, eval_samples: 400, metric: 'f1' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(gate.verdict, 'improved');
    assert.ok(!new RegExp(['d','s','h','[_-]finetuning'].join(''), 'i').test(JSON.stringify(gate)));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-llm-finetune-dataset-gate', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
