#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, PKG_ROOT } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-rdoc-test-'));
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

  await runCase('T20_1_repodoc_broken_links_and_traversal_markdown', true, async () => {
    const repo = path.join(sandbox.root, 'repo_links');
    fs.mkdirSync(path.join(repo, 'project_docs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'project_docs/INDEX.md'),
      '# Index\n\n- [missing](./nope.md)\n- [escape](../../../etc/passwd)\n'
    );
    const res = await call('repo_doc_verify_links_and_contract', { repo_dir: 'repo_links' });
    assert.equal(res.ok, false, 'broken & traversal markdown links must fail verification');
    const txt = JSON.stringify(res.link_check);
    assert.ok(txt.includes('nope.md'), 'broken link must be reported');
    assert.ok(txt.includes('passwd'), 'traversal link must be reported');
    assert.equal(txt.includes('root:x:0:0'), false, 'must never disclose host file contents');
  });

  await runCase('T20_2_repodoc_stale_hash_tamper_detection', true, async () => {
    const repo = path.join(sandbox.root, 'repo_hash');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/app.py'), 'def greet(name: str) -> str:\n    return f"hi {name}"\n');
    const syncRes = await call('repo_doc_sync_manifest', { repo_dir: 'repo_hash', check_only: false });
    assert.equal(syncRes.ok, true, `initial sync failed: ${JSON.stringify(syncRes)}`);

    // Mutate documented source file and verify stale hash / drift detection
    fs.writeFileSync(path.join(repo, 'src/app.py'), 'def greet(name: str) -> str:\n    return f"TAMPERED {name}"\n\ndef extra():\n    return 42\n');
    const checkRes = await call('repo_doc_sync_manifest', { repo_dir: 'repo_hash', check_only: true });
    const serialized = JSON.stringify(checkRes);
    // Sync dry-run detects changed/stale/dirty source directory or hash diff
    assert.ok(
      checkRes.ok === false || /stale|changed|modified|drift|dirty|update|pending/i.test(serialized),
      `expected drift detection after mutating src/app.py, got: ${serialized.slice(0, 500)}`
    );
  });

  await runCase('T20_3_repodoc_readonly_pkg_and_path_traversal', true, async () => {
    await assert.rejects(
      () => call('repo_doc_scan', { repo_dir: '../../etc' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const repo = path.join(sandbox.root, 'repo_ro');
    fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'pkg/mod.py'), 'X = 1\n');
    const scan = await call('repo_doc_scan', { repo_dir: 'repo_ro' });
    assert.equal(scan.ok, true);
    // Verify no __pycache__ created inside package src/core/tools
    assert.equal(fs.existsSync(path.join(PKG_ROOT, 'src/core/tools/__pycache__')), false);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-repo-doc-hash-verifier', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
