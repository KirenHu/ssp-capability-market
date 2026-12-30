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
  // T06_1: broken YAML & unsupported version: 99 fail closed with invalid-vocabulary
  await runCase('T06_1_vocab_invalid_yaml_and_unsupported_version', true, async () => {
    const repo = path.join(sandbox.root, 'repo_bad');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'broken.yaml'), 'version: 1\nconcepts: [unclosed\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'v99.yaml'), 'version: 99\nconcepts: []\n', 'utf8');
    await assert.rejects(
      () => tools.get('vocab_drift_scan').handler({ repo_dir: 'repo_bad', vocabulary_path: 'repo_bad/broken.yaml' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'invalid-vocabulary' && Array.isArray(err.issues) && err.issues.length > 0
    );
    await assert.rejects(
      () => tools.get('vocab_drift_scan').handler({ repo_dir: 'repo_bad', vocabulary_path: 'repo_bad/v99.yaml' }, { dataDir: sandbox.root, sandbox }),
      (err) => err.code === 'invalid-vocabulary' && Array.isArray(err.issues) && err.issues.length > 0
    );
  });

  // T06_2: detects contract & duplicate/variant drift across multi-unit TS and Python packages
  await runCase('T06_2_vocab_detects_contract_and_symbol_drift', true, async () => {
    const repo = path.join(sandbox.root, 'repo_ok');
    fs.mkdirSync(path.join(repo, 'services/billing/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/fulfillment/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/analytics'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'services/billing/package.json'), '{"name":"billing"}', 'utf8');
    fs.writeFileSync(path.join(repo, 'services/fulfillment/package.json'), '{"name":"fulfillment"}', 'utf8');
    fs.writeFileSync(path.join(repo, 'services/analytics/pyproject.toml'), '[project]\nname = "analytics"\n', 'utf8');
    const vocab = [
      'version: 1',
      'concepts:',
      '  - id: commerce.order',
      '    terms:',
      '      - 订单',
      '      - Order',
      '    kind: entity',
      '    lifecycle: active',
      '    canonical:',
      '      file: services/billing/src/order.ts',
      '      symbol: Order',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'semantics.yaml'), vocab, 'utf8');
    fs.writeFileSync(path.join(repo, 'services/billing/src/order.ts'), 'export interface Order {\n  orderId: string;\n  customerId: string;\n  totalAmount: number;\n}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'services/fulfillment/src/order.ts'), 'export interface Order {\n  orderId: string;\n  customerId: string;\n  amount: number;\n}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'services/analytics/order.py'), 'from dataclasses import dataclass\n@dataclass\nclass Order:\n    orderId: str\n    customerId: str\n    totalAmount: float\n', 'utf8');

    const res = await tools.get('vocab_drift_scan').handler(
      { repo_dir: 'repo_ok', vocabulary_path: 'repo_ok/semantics.yaml', mode: 'all', min_confidence: 'low' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.ok, true);
    assert.ok(res.scanned.files >= 3);
    assert.ok(res.total >= 1, 'Must detect semantic drift findings across TS/Python');
    assert.ok((res.counts['contract-drift'] || 0) + (res.counts['duplicate-type'] || 0) >= 1, 'Must detect contract-drift or duplicate-type across units');
  });

  // T06_3: path traversal rejected + missing vocab fails cleanly without forbidden default path
  await runCase('T06_3_vocab_path_traversal_and_missing_vocab', true, async () => {
    await assert.rejects(
      () => tools.get('vocab_drift_scan').handler({ repo_dir: 'repo_ok', vocabulary_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    let caught = null;
    try {
      await tools.get('vocab_drift_scan').handler({ repo_dir: 'repo_ok', vocabulary_path: 'repo_ok/nope.yaml' }, { dataDir: sandbox.root, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'vocabulary-missing');
    assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(caught.message));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-domain-vocabulary-drift', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
