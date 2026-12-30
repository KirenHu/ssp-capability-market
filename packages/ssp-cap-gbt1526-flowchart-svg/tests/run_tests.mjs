#!/usr/bin/env node
/**
 * Comprehensive & Dirty-Data Boundary Tests for ssp-cap-gbt1526-flowchart-svg
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-gbt1526-tests';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tool = createServiceTools()[0];
  const call = (args) => tool.handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  async function runCase(name, dirty, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 });
    } catch (err) {
      results.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: err?.message || String(err) });
    }
  }

  // T1: SVG XSS injection escaping in node & edge labels
  await runCase('T1_svg_xss_injection_in_node_label', true, async () => {
    const src = [
      'flowchart TD',
      '  A["<script>alert(1)</script>"] -->|"x onclick=y"| B{"判断 & <test>"}',
    ].join('\n');
    const res = await call({ source: src, out_svg_path: 'out/xss_safe.svg' });
    assert.ok(res.svg.includes('<svg'));
    assert.ok(!res.svg.includes('<script>'), 'Raw <script> tag MUST NOT appear in SVG');
    assert.ok(res.svg.includes('&lt;script&gt;'), 'Script label must be XML-escaped');
    assert.ok(res.svg.includes('&amp;'), 'Ampersand must be XML-escaped');
    assert.ok(fs.existsSync(sandbox.resolve('out/xss_safe.svg')));
  });

  // T2: Cyclic loopback flowchart + 120-char mixed CJK/ASCII labels + GB/T 1526 shapes + A4 pagination
  await runCase('T2_cyclic_flowchart_and_long_cjk_labels', true, async () => {
    const longLabel = '企业级复杂财务审批流程校验节点'.repeat(6) + ' (GB/T 1526-1989 Compliance Check 2026)';
    const src = [
      'flowchart TD',
      '  S([开始]) --> I[/输入原始报销单据/]',
      `  I --> A["${longLabel}"]`,
      '  A --> P[[调用合规校验子程序]]',
      '  P --> D{复核是否通过}',
      '  D -->|通过| E([结束])',
      '  D -->|驳回重试| A',
    ].join('\n');
    const res = await call({ source: src, paper: 'A4' });
    assert.equal(res.node_count, 6);
    assert.equal(res.edge_count, 6);
    assert.ok(res.svg.includes('<svg'));
    assert.ok(res.svg.includes('</svg>'));
    assert.ok(typeof res.self_check.ok === 'boolean');
  });

  // T3: Unsupported diagram types (sequenceDiagram, gantt) & empty input rejected cleanly
  await runCase('T3_unsupported_gantt_sequence_and_empty_input', true, async () => {
    await assert.rejects(() => call({ source: '   \n\t  ' }), /Empty/i);
    await assert.rejects(() => call({ source: 'sequenceDiagram\n  A->>B: hi' }), /Unsupported/i);
    await assert.rejects(() => call({ source: 'gantt\n  title Demo' }), /Unsupported/i);
  });

  // T4: Path traversal on both input_path and out_svg_path
  await runCase('T4_path_traversal_on_input_and_out_svg', true, async () => {
    await assert.rejects(
      () => call({ input_path: '../../etc/passwd' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => call({ source: 'flowchart TD\n  A[Start] --> B[End]', out_svg_path: '../escape.svg' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({
    service_id: 'ssp-cap-gbt1526-flowchart-svg',
    total: results.length,
    passed,
    failed,
    dirty_data_cases: results.filter((r) => r.dirty_data).length,
    cases: results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
