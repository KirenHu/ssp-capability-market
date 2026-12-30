#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-miniapp';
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

  await run('T23_1_miniapp_undeclared_privacy_api_and_silent_fail', true, async () => {
    const proj = path.join(sandbox.root, 'app_bad');
    fs.mkdirSync(path.join(proj, 'pages', 'index'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'images'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }), 'utf8');
    fs.writeFileSync(path.join(proj, 'pages', 'index', 'index.js'), 'Page({ onLoad() { wx.getLocation({ fail: () => {} }); wx.getClipboardData({}); } });\n', 'utf8');
    fs.writeFileSync(path.join(proj, 'pages', 'index', 'index.wxml'), '<view>hi</view>', 'utf8');
    fs.writeFileSync(path.join(proj, 'images', 'unused_banner.png'), Buffer.alloc(300 * 1024, 1));

    const priv = await call('miniapp_privacy_audit', { project_dir: 'app_bad' });
    assert.ok(JSON.stringify(priv).includes('getLocation'), 'Must detect wx.getLocation');
    const rel = await call('miniapp_release_audit', { project_dir: 'app_bad' });
    assert.equal(rel.data.verdict, 'NEEDS-WORK');
    const ast = await call('miniapp_asset_audit', { project_dir: 'app_bad' });
    assert.ok(ast.data.unused >= 1 && ast.data.unusedBytes >= 300 * 1024, 'Must flag unused 300KB PNG');
  });

  await run('T23_2_miniapp_malformed_app_json_and_empty_dir', true, async () => {
    const broken = path.join(sandbox.root, 'app_broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'app.json'), '{broken json', 'utf8');
    const empty = path.join(sandbox.root, 'app_empty');
    fs.mkdirSync(empty, { recursive: true });

    const r1 = await call('miniapp_release_audit', { project_dir: 'app_broken' });
    assert.equal(r1.data.verdict, 'NEEDS-WORK');
    const r2 = await call('miniapp_release_audit', { project_dir: 'app_empty' });
    assert.ok(r2.data && typeof r2.text === 'string');
  });

  await run('T23_3_miniapp_tilde_and_path_traversal_reject', true, async () => {
    await assert.rejects(() => call('miniapp_privacy_audit', { project_dir: '~/.ssh' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    await assert.rejects(() => call('miniapp_privacy_audit', { project_dir: '../../etc' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-wechat-miniapp-compliance-auditor', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
