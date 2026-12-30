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
  // T07_1: missing key 'bye' & placeholder mismatch ({name} vs {user})
  await runCase('T07_1_i18n_placeholder_mismatch_and_missing_keys', true, async () => {
    const ws = path.join(sandbox.root, 'ws_t1');
    fs.mkdirSync(path.join(ws, 'locales'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'locales/en.json'), JSON.stringify({ greeting: 'Hello {name}', bye: 'Bye' }, null, 2));
    fs.writeFileSync(path.join(ws, 'locales/zh.json'), JSON.stringify({ greeting: '你好 {user}' }, null, 2));
    const res = await tools.get('i18n_audit_locales').handler({ workspace_path: 'ws_t1', base_locale: 'en', no_code_orphans: true }, { dataDir: sandbox.root, sandbox });
    assert.equal(res.gate_passed, false, 'Audit gate must FAIL on missing key & placeholder mismatch');
    const txt = JSON.stringify(res.result);
    assert.ok(txt.includes('bye'), 'Must flag missing key bye');
    assert.ok(txt.includes('greeting'), 'Must flag placeholder mismatch on greeting');
  });

  // T07_2: malformed JSON & unclosed Android strings.xml handled cleanly
  await runCase('T07_2_i18n_malformed_json_and_xml_locale', true, async () => {
    const ws = path.join(sandbox.root, 'ws_t2');
    fs.mkdirSync(path.join(ws, 'locales'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'res/values'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'locales/en.json'), JSON.stringify({ a: 'ok' }));
    fs.writeFileSync(path.join(ws, 'locales/fr.json'), '{invalid');
    fs.writeFileSync(path.join(ws, 'res/values/strings.xml'), '<resources><string name="a">unclosed');
    const res = await tools.get('i18n_audit_locales').handler({ workspace_path: 'ws_t2', base_locale: 'en', no_code_orphans: true }, { dataDir: sandbox.root, sandbox });
    assert.equal(res.gate_passed, false, 'Corrupt locale files must not pass gate');
  });

  // T07_3: AST scan detects hardcoded UI text in TSX & Vue SFC
  await runCase('T07_3_i18n_ast_hardcoded_jsx_and_vue_sfc', true, async () => {
    const ws = path.join(sandbox.root, 'ws_t3');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src/OrderBtn.tsx'), 'export function OrderBtn() { return <button>提交订单</button>; }\n');
    fs.writeFileSync(path.join(ws, 'src/Card.vue'), '<template><p>Submit Order</p></template>\n<script setup>const x = 1;</script>\n');
    const res = await tools.get('i18n_scan_hardcoded_strings').handler({ workspace_path: 'ws_t3' }, { dataDir: sandbox.root, sandbox });
    const txt = JSON.stringify(res.result);
    assert.ok(txt.includes('提交订单'), 'Must detect hardcoded Chinese TSX text');
    assert.ok(txt.includes('Submit Order'), 'Must detect hardcoded English Vue text');
  });

  // T07_4: path traversal rejected & zero state leaked outside --data
  await runCase('T07_4_i18n_sandbox_and_home_tmpdir_isolation', true, async () => {
    await assert.rejects(
      () => tools.get('i18n_audit_locales').handler({ workspace_path: '../../etc' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const leakedTmp = fs.readdirSync('/tmp').filter((f) => f.startsWith('free-uses-'));
    assert.equal(leakedTmp.length, 0, 'Must write zero free-uses-* files to /tmp');
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-i18n-ast-auditor', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
