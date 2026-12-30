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
  // T18_1: cyclic dependency A->B->A and missing parent module fail L2 validation
  await runCase('T18_1_arch_cycle_and_orphan_module_fail', true, async () => {
    const initRes = await tools.get('arch_tree_init_and_diff').handler(
      { action: 'init', project_dir: 'normify-cyc', root_id: 'app', name_zh: '主系统', name_en: 'App' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(initRes.ok, true, 'normify_project_init must succeed');
    const mkMod = (uid, id, parent, zh, en, depTo) => [
      '---',
      `uid: "${uid}"`,
      `id: ${id}`,
      `parent: ${parent}`,
      'state: planned',
      `name: {zh: "${zh}", en: "${en}"}`,
      `description: {zh: "${zh}模块", en: "${en} module"}`,
      'revision: "0000000000000000000000000000000000000000"',
      'updated_at: "2026-12-29T00:00:00.000Z"',
      'fingerprint: pending',
      'source: []',
      'apis: []',
      ...(depTo ? ['deps:', `  - kind: call`, `    to: ${depTo}`] : []),
      '---',
      '',
    ].join('\n');
    const modDir = path.join(sandbox.root, 'normify-cyc/modules');
    fs.mkdirSync(path.join(modDir, 'app/a'), { recursive: true });
    fs.mkdirSync(path.join(modDir, 'app/b'), { recursive: true });
    fs.mkdirSync(path.join(modDir, 'app/ghost/orphan'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'app/a/index.md'), mkMod('a1b2c3d4', 'app.a', 'app', '模块A', 'ModA', 'app.b'), 'utf8');
    fs.writeFileSync(path.join(modDir, 'app/b/index.md'), mkMod('b2c3d4e5', 'app.b', 'app', '模块B', 'ModB', 'app.a'), 'utf8');
    fs.writeFileSync(path.join(modDir, 'app/ghost/orphan/index.md'), mkMod('c3d4e5f6', 'app.ghost.orphan', 'app.ghost', '孤儿', 'Orphan', null), 'utf8');
    const val = await tools.get('arch_tree_validate').handler({ project_dir: 'normify-cyc' }, { dataDir: sandbox.root, sandbox });
    assert.equal(val.ok, false, 'Cyclic + orphan tree MUST fail L2 validation');
    const txt = JSON.stringify(val);
    assert.ok(/cycle|环|acyclic/i.test(txt), 'Must report dependency cycle');
    assert.ok(/ghost|parent|父/i.test(txt), 'Must report orphan missing parent');
  });

  // T18_2: malformed YAML frontmatter fails cleanly & <script> title safely escaped in rendered HTML
  await runCase('T18_2_arch_malformed_yaml_frontmatter_and_xss_title', true, async () => {
    const initBad = await tools.get('arch_tree_init_and_diff').handler(
      { action: 'init', project_dir: 'normify-bad-yaml', root_id: 'app', name_zh: '主系统', name_en: 'App' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(initBad.ok, true);
    fs.mkdirSync(path.join(sandbox.root, 'normify-bad-yaml/modules/bad'), { recursive: true });
    fs.writeFileSync(path.join(sandbox.root, 'normify-bad-yaml/modules/bad/index.md'), '---\nid: [unclosed\n---\n', 'utf8');
    const valBad = await tools.get('arch_tree_validate').handler({ project_dir: 'normify-bad-yaml' }, { dataDir: sandbox.root, sandbox });
    assert.equal(valBad.ok, false);

    const initXss = await tools.get('arch_tree_init_and_diff').handler(
      { action: 'init', project_dir: 'normify-xss', root_id: 'app', name_zh: '<script>alert(1)</script>', name_en: 'SafeApp' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(initXss.ok, true);
    // Add apis: [] to leaf root module so L2 validation & build pass cleanly
    const rootMd = path.join(sandbox.root, 'normify-xss/modules/app/index.md');
    fs.writeFileSync(rootMd, fs.readFileSync(rootMd, 'utf8').replace('source: []', 'source: []\napis: []'), 'utf8');
    const built = await tools.get('arch_tree_compile_and_render').handler({ project_dir: 'normify-xss', action: 'build' }, { dataDir: sandbox.root, sandbox });
    assert.equal(built.ok, true, 'Valid tree build must succeed');
    const rendered = await tools.get('arch_tree_compile_and_render').handler({ project_dir: 'normify-xss', action: 'render', out_name: 'map.html' }, { dataDir: sandbox.root, sandbox });
    assert.equal(rendered.ok, true, 'HTML render must succeed');
    const htmlPath = rendered.out || rendered.path || path.join(sandbox.root, 'normify-xss/map.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'Raw <script>alert(1)</script> must be escaped/serialized safely');
  });

  // T18_3: traversal in project_dir and out_name rejected fail-closed
  await runCase('T18_3_arch_outname_traversal_and_sandbox_escape', true, async () => {
    await assert.rejects(
      () => tools.get('arch_tree_validate').handler({ project_dir: '../../etc' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.get('arch_tree_compile_and_render').handler({ project_dir: 'normify-xss', action: 'render', out_name: '../../escape.html' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-fractal-arch-tree-compiler', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
