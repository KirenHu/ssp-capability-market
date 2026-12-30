#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-pyimp-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('T09_1_pyimpact_syntax_error_and_dynamic_import', true, async () => {
    const repo = path.join(sandbox.root, 'repo1');
    fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'pkg/__init__.py'), '');
    fs.writeFileSync(path.join(repo, 'pkg/good.py'), 'def add(a, b): return a + b\n');
    fs.writeFileSync(path.join(repo, 'pkg/broken.py'), 'def broken(:\n    pass\n');
    fs.writeFileSync(path.join(repo, 'pkg/dynamic.py'), 'import importlib\ndef load(user_mod): return importlib.import_module(user_mod)\n');
    fs.writeFileSync(path.join(repo, 'tests/test_good.py'), 'from pkg.good import add\ndef test_add(): assert add(1,2)==3\n');

    const res = await call('pytest_impact_analyze', { repo_dir: 'repo1', changed_files: ['pkg/good.py'] });
    assert.equal(res.ok, true);
    const serialized = JSON.stringify(res);
    assert.ok(serialized.includes('test_good.py'), 'healthy dependent test must be selected');
    assert.ok((res.unresolved?.length || 0) > 0 || (res.problems?.length || 0) > 0, 'broken/dynamic must be reported');
  });

  await runCase('T09_2_pyimpact_cyclic_imports_and_conftest', true, async () => {
    const repo = path.join(sandbox.root, 'repo2');
    fs.mkdirSync(path.join(repo, 'cyc'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'cyc/__init__.py'), '');
    fs.writeFileSync(path.join(repo, 'cyc/a.py'), 'from cyc import b\nVAL = 1\n');
    fs.writeFileSync(path.join(repo, 'cyc/b.py'), 'from cyc import a\nVAL2 = 2\n');
    fs.writeFileSync(path.join(repo, 'tests/conftest.py'), 'import pytest\n');
    fs.writeFileSync(path.join(repo, 'tests/test_cyc.py'), 'from cyc import a\ndef test_v(): assert a.VAL == 1\n');

    const res1 = await call('pytest_impact_analyze', { repo_dir: 'repo2', changed_files: ['cyc/a.py'] });
    assert.equal(res1.ok, true);
    assert.ok(JSON.stringify(res1).includes('test_cyc.py'));

    const res2 = await call('pytest_impact_analyze', { repo_dir: 'repo2', changed_files: ['tests/conftest.py'] });
    assert.equal(res2.ok, true);
    assert.ok(JSON.stringify(res2).includes('test_cyc.py'));
    assert.equal(fs.existsSync(path.join(sandbox.root, '.impact_cache')), true);

    const q = await call('pytest_impact_query', { repo_dir: 'repo2', action: 'query', target_file: 'cyc/a.py' });
    assert.equal(q.ok, true);
  });

  await runCase('T09_3_pyimpact_path_traversal_and_tilde_reject', true, async () => {
    await assert.rejects(
      () => call('pytest_impact_analyze', { repo_dir: '~/secret_repo' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('pytest_impact_analyze', { repo_dir: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call('pytest_impact_analyze', { repo_dir: 'repo2', changed_files: ['../escape.py'] }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-python-pytest-impact', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
