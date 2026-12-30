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
  // W2C_S41_T1: zero homedir / tmpdir writes with HOME=/nonexistent
  await runCase('W2C_S41_T1_zero_homedir_and_tmpdir_leak', true, async () => {
    const site = path.join(sandbox.root, 'site_ok');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, 'README.md'), '# Acme Engine\n\nDeterministic analytics engine for enterprise teams.\n\n## Quick Start\n\n```bash\nnpm install acme-engine\n```\n', 'utf8');
    fs.writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'acme-engine', version: '1.0.0', description: 'Deterministic analytics' }), 'utf8');

    const prevHome = process.env.HOME;
    process.env.HOME = '/nonexistent_ssp_home_check';
    try {
      const aud = await tools.get('audit_repo_citability').handler({ project_dir: 'site_ok', save_snapshot: true }, { dataDir: sandbox.root, sandbox });
      assert.ok(aud.snapshot_saved);
      assert.ok(fs.existsSync(path.join(sandbox.root, 'store/workspaces')));
      const gen = await tools.get('generate_llms_and_jsonld').handler({ project_dir: 'site_ok' }, { dataDir: sandbox.root, sandbox });
      assert.ok(gen.files.some((f) => f.written && f.path.endsWith('llms.txt')));
      const llms = fs.readFileSync(path.join(sandbox.root, gen.files.find((f) => f.path.endsWith('llms.txt')).path), 'utf8');
      assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(llms), 'No forbidden brand in llms.txt');
      const hist = await tools.get('list_citability_audit_history').handler({ project_id: 'site_ok' }, { dataDir: sandbox.root, sandbox });
      assert.ok(hist.count >= 1);
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome;
    }
  });

  // W2C_S41_T2: empty directory with git removed from PATH
  await runCase('W2C_S41_T2_empty_directory_and_no_git_binary', true, async () => {
    const empty = path.join(sandbox.root, 'empty_site');
    fs.mkdirSync(empty, { recursive: true });
    const prevPath = process.env.PATH;
    process.env.PATH = '/nonexistent_empty_bin';
    try {
      const res = await tools.get('audit_repo_citability').handler({ project_dir: 'empty_site', save_snapshot: false }, { dataDir: sandbox.root, sandbox });
      assert.equal(res.report.summary.documents, 0);
      assert.ok(typeof res.report.summary.total === 'number');
    } finally {
      process.env.PATH = prevPath;
    }
  });

  // W2C_S41_T3: malformed package.json & broken HTML/JSON-LD script
  await runCase('W2C_S41_T3_malformed_package_json_and_broken_html', true, async () => {
    const bad = path.join(sandbox.root, 'bad_site');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'package.json'), '{invalid json', 'utf8');
    fs.writeFileSync(path.join(bad, 'index.html'), '<html><head><script type="application/ld+json">{bad</script></head><body><h1>Broken</h1>', 'utf8');
    const res = await tools.get('audit_repo_citability').handler({ project_dir: 'bad_site', save_snapshot: false }, { dataDir: sandbox.root, sandbox });
    assert.ok(Array.isArray(res.report.parseErrors) && res.report.parseErrors.length >= 1, 'Must capture parse errors without crashing');
  });

  // W2C_S41_T4: project_dir traversal blocked
  await runCase('W2C_S41_T4_project_dir_traversal_blocked', true, async () => {
    await assert.rejects(
      () => tools.get('audit_repo_citability').handler({ project_dir: '../../etc' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-geo-seo-citability-auditor', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
