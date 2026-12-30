#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-df-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('E2E_clean_dockerfile_and_explain', false, async () => {
    const dir = path.join(sandbox.root, 'clean_app');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(dir, 'Dockerfile'), [
      'FROM node:22-alpine',
      'WORKDIR /app',
      'COPY app.js ./',
      'USER node',
      'HEALTHCHECK CMD node -e "process.exit(0)"',
      'CMD ["node", "app.js"]',
    ].join('\n') + '\n');
    const lint = await call('dockerfile_lint', { dockerfile_path: 'clean_app/Dockerfile', context_dir: 'clean_app' });
    assert.equal(lint.tool, 'dockerfile_audit');
    const bud = await call('dockerfile_size_budget', { dockerfile_path: 'clean_app/Dockerfile', context_dir: 'clean_app', budget_mb: 300 });
    assert.equal(bud.tool, 'dockerfile_audit');
    assert.equal(bud.estimated, true); assert.ok(typeof bud.totalBytes === 'number' && bud.totalBytes > 0);
    const exp = await call('dockerfile_context_and_base_audit', { action: 'explain' });
    assert.ok(exp.count > 0);
  });

  await runCase('T02_1_dockerfile_secret_leak_redaction', true, async () => {
    const secretVal = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const pwdVal = 'SuperSecret123!';
    const dfPath = path.join(sandbox.root, 'Dockerfile.secret');
    fs.writeFileSync(dfPath, [
      'FROM node:22-alpine',
      `ENV AWS_SECRET_ACCESS_KEY=${secretVal}`,
      `ARG DB_PASSWORD=${pwdVal}`,
      'CMD ["node"]',
    ].join('\n') + '\n');
    const res = await call('dockerfile_lint', { dockerfile_path: 'Dockerfile.secret' });
    const serialized = JSON.stringify(res);
    assert.ok(res.findings.length > 0, 'must detect secret leak findings');
    assert.equal(serialized.includes(secretVal), false, 'plaintext AWS secret must be redacted');
    assert.equal(serialized.includes(pwdVal), false, 'plaintext DB password must be redacted');
    assert.match(serialized, /REDACTED/i);
  });

  await runCase('T02_2_dockerfile_malformed_heredoc_and_empty', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'Dockerfile.empty'), '');
    const emptyRes = await call('dockerfile_lint', { dockerfile_path: 'Dockerfile.empty' });
    assert.equal(emptyRes.verdict, 'unsupported');

    fs.writeFileSync(path.join(sandbox.root, 'Dockerfile.heredoc'), 'FROM alpine:3.20\nRUN <<EOF\necho hi\n');
    const hdRes = await call('dockerfile_lint', { dockerfile_path: 'Dockerfile.heredoc' });
    assert.ok(hdRes && typeof hdRes.verdict === 'string');

    fs.writeFileSync(path.join(sandbox.root, 'Dockerfile.unknown'), 'FROM custom.internal.corp/mystery-os:9.9\nCMD ["true"]\n');
    const unkRes = await call('dockerfile_size_budget', { dockerfile_path: 'Dockerfile.unknown' });
    const unkStr = JSON.stringify(unkRes);
    assert.match(unkStr, /unknown_base/i);
    assert.equal(unkRes.size?.totalBytes ?? null, null);
  });

  await runCase('T02_3_dockerfile_path_traversal_and_symlink_context', true, async () => {
    await assert.rejects(
      () => call('dockerfile_lint', { dockerfile_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    const ctxDir = path.join(sandbox.root, 'sym_ctx');
    fs.mkdirSync(ctxDir, { recursive: true });
    fs.writeFileSync(path.join(ctxDir, 'ok.txt'), 'hello');
    fs.symlinkSync('/etc', path.join(ctxDir, 'etc_link'));
    fs.writeFileSync(path.join(ctxDir, 'Dockerfile'), 'FROM alpine:3.20\nCOPY . /app\nUSER nobody\n');
    const res = await call('dockerfile_size_budget', { dockerfile_path: 'sym_ctx/Dockerfile', context_dir: 'sym_ctx' });
    const serialized = JSON.stringify(res);
    assert.equal(new RegExp("\\b" + "d" + "sh\\b|" + "d" + "sh[-_]", "i").test(serialized), false, 'zero forbidden tokens in output');
    // Symlink to /etc must NOT inflate copied bytes to /etc size
    const copiedBytes = res.size?.copy?.bytes ?? 0;
    assert.ok(copiedBytes < 50000, `symlink /etc should not be traversed, got ${copiedBytes} bytes`);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-dockerfile-lint-size-budget', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
