#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-jupyter';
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

  await run('W2C_S52_T1_symlinked_requirements_txt_escape_blocked', true, async () => {
    const dir = path.join(sandbox.root, 'nb_proj');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'demo.ipynb'), JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [{ cell_type: 'code', execution_count: 1, source: ['x = 1\n'], outputs: [] }],
    }), 'utf8');
    fs.symlinkSync('/etc/passwd', path.join(dir, 'requirements.txt'));

    const res = await call('audit_jupyter_notebook', { notebook_path: 'nb_proj/demo.ipynb' });
    assert.equal(res.summary.environment_files.length, 0, 'External symlink requirements.txt must NOT be hashed');
    assert.ok(res.summary.capture_warnings.some((w) => /symlink/i.test(w)));
    await assert.rejects(() => call('audit_jupyter_notebook', { notebook_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  await run('W2C_S52_T2_out_of_order_execution_and_sarif_driver', true, async () => {
    const res = await call('audit_jupyter_notebook', {
      include_sarif: true,
      notebook_json: {
        nbformat: 4, nbformat_minor: 5, metadata: {},
        cells: [
          { cell_type: 'code', execution_count: 5, source: ['import random\nx = random.random()\n'], outputs: [] },
          { cell_type: 'code', execution_count: 2, source: ['y = x + 1\n'], outputs: [] },
          { cell_type: 'code', execution_count: null, source: ['print(y)\n'], outputs: [] },
        ],
      },
    });
    assert.ok(res.findings.length >= 2, 'Must flag non-monotonic execution and unexecuted cells');
    assert.equal(res.sarif.runs[0].tool.driver.name, 'jupyter-repro-auditor');
  });

  await run('W2C_S52_T3_corrupt_ipynb_json_and_missing_cells_array', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'broken.ipynb'), '{"cells":[', 'utf8');
    await assert.rejects(() => call('audit_jupyter_notebook', { notebook_path: 'broken.ipynb' }), (e) => e.code === 'INVALID_JSON');
    await assert.rejects(() => call('audit_jupyter_notebook', { notebook_json: { nbformat: 4 } }), (e) => e.code === 'NOT_NOTEBOOK');
  });

  await run('W2C_S52_T4_secret_redaction_in_cell_outputs', true, async () => {
    const res = await call('sanitize_notebook_cell_secrets', {
      cells: ['aws=AKIAIOSFODNN7EXAMPLE', 'gh=ghp_1234567890abcdefghij1234567890abcd', 'clean text'],
    });
    assert.equal(res.redacted_count, 2);
    assert.ok(res.sanitized[0].includes('[REDACTED_SECRET]'));
    assert.ok(res.sanitized[1].includes('[REDACTED_SECRET]'));
    assert.equal(res.sanitized[2], 'clean text');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-jupyter-repro-auditor', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
