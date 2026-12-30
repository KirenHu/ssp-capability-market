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
  // T08_1: non-semver aliases (npm:, file:, latest) marked unevaluated, no false conflict
  await runCase('T08_1_npm_non_semver_aliases_unevaluated', true, async () => {
    const pDir = path.join(sandbox.root, 'proj_alias');
    fs.mkdirSync(path.join(pDir, 'node_modules/pkg-a'), { recursive: true });
    fs.writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({
      name: 'proj-alias',
      version: '1.0.0',
      dependencies: {
        foo: 'npm:bar@^1.0.0',
        baz: 'file:../local',
        qux: 'latest',
        'pkg-a': '^1.0.0',
      },
    }));
    fs.writeFileSync(path.join(pDir, 'node_modules/pkg-a/package.json'), JSON.stringify({
      name: 'pkg-a',
      version: '1.0.0',
      peerDependencies: { foo: 'npm:bar@^1.0.0', qux: 'latest' },
    }));
    const res = await tools.get('npm_dep_conflicts_and_fix_plan').handler(
      { project_dir: 'proj_alias', action: 'conflicts' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.tool, 'npm_dep_audit');
    const serialized = JSON.stringify(res);
    assert.ok(!new RegExp(['d','s','h','[_-]?pkg'].join(''), 'i').test(serialized), 'Zero forbidden host token');
    assert.ok(Array.isArray(res.issues) && typeof res.unevaluated === 'number');
    // Must not falsely classify npm:/latest peers as hard version conflicts
    const hardConflicts = (res.issues || []).filter((c) => c.severity === 'error' && (c.package === 'foo' || c.package === 'qux') && c.kind === 'version-mismatch');
    assert.equal(hardConflicts.length, 0);
  });

  // T08_2: corrupt package-lock.json + circular symlink inside node_modules
  await runCase('T08_2_npm_corrupt_lockfile_and_symlink_cycle', true, async () => {
    const pDir = path.join(sandbox.root, 'proj_cycle');
    fs.mkdirSync(path.join(pDir, 'node_modules/a/node_modules'), { recursive: true });
    fs.writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({ name: 'proj-cycle', version: '1.0.0', dependencies: { a: '^1.0.0' } }));
    fs.writeFileSync(path.join(pDir, 'package-lock.json'), '{broken');
    fs.writeFileSync(path.join(pDir, 'node_modules/a/package.json'), JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { b: '^1.0.0' } }));
    fs.symlinkSync('../../a', path.join(pDir, 'node_modules/a/node_modules/b'));
    const res = await tools.get('npm_dep_conflicts_and_fix_plan').handler(
      { project_dir: 'proj_cycle', action: 'conflicts' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.tool, 'npm_dep_audit');
    assert.ok(res.stats.packages >= 1);
    const notesText = JSON.stringify(res.notes || []);
    assert.ok(notesText.includes('package-lock.json') || res.lock?.status !== 'parsed');
  });

  // T08_3: path traversal rejected + zero forbidden host tokens + escaping symlink blocked
  await runCase('T08_3_npm_path_traversal_and_clean_tool_token', true, async () => {
    await assert.rejects(
      () => tools.get('npm_dep_why').handler({ project_dir: '../../etc', package_name: 'x' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const pDir = path.join(sandbox.root, 'proj_clean');
    fs.mkdirSync(path.join(pDir, 'node_modules/escape_link'), { recursive: true });
    fs.rmSync(path.join(pDir, 'node_modules/escape_link'), { recursive: true, force: true });
    fs.symlinkSync('/etc', path.join(pDir, 'node_modules/escape_link'));
    fs.writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({ name: 'clean', version: '1.0.0' }));
    const res = await tools.get('npm_dep_why').handler({ project_dir: 'proj_clean' }, { dataDir: sandbox.root, sandbox });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'missing_package');
    const txt = JSON.stringify(res);
    assert.ok(!new RegExp(['d','s','h','[_-]?pkg'].join(''), 'i').test(txt), 'No forbidden host token leak');
  });

  // Happy path: duplicate package detection + why trace
  await runCase('happy_path_dupes_and_why', false, async () => {
    const pDir = path.join(sandbox.root, 'proj_dupes');
    fs.mkdirSync(path.join(pDir, 'node_modules/lodash'), { recursive: true });
    fs.mkdirSync(path.join(pDir, 'node_modules/sub/node_modules/lodash'), { recursive: true });
    fs.writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lodash: '^4.17.21', sub: '^1.0.0' } }));
    fs.writeFileSync(path.join(pDir, 'node_modules/lodash/package.json'), JSON.stringify({ name: 'lodash', version: '4.17.21' }));
    fs.writeFileSync(path.join(pDir, 'node_modules/sub/package.json'), JSON.stringify({ name: 'sub', version: '1.0.0', dependencies: { lodash: '^3.10.1' } }));
    fs.writeFileSync(path.join(pDir, 'node_modules/sub/node_modules/lodash/package.json'), JSON.stringify({ name: 'lodash', version: '3.10.1' }));
    const dupes = await tools.get('npm_dep_dupes').handler({ project_dir: 'proj_dupes' }, { dataDir: sandbox.root, sandbox });
    assert.ok(dupes.groups.some((d) => d.name === 'lodash' && d.copies.length === 2));
    const why = await tools.get('npm_dep_why').handler({ project_dir: 'proj_dupes', package_name: 'lodash' }, { dataDir: sandbox.root, sandbox });
    assert.equal(why.ok, true);
    assert.equal(why.copies.length, 2);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-npm-dependency-conflict-analyzer', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
