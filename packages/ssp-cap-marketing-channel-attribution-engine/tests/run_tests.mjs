#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-attribution';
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

  await run('W2C_S59_T1_invalid_calendar_date_feb31_rejected', true, async () => {
    await assert.rejects(
      () => call('attribute_marketing_channels', {
        events: [
          { type: 'touch', user_id: 'u1', channel: 'search', timestamp: '2026-02-31T10:00:00Z' },
          { type: 'conversion', user_id: 'u1', revenue: 100, timestamp: '2026-03-04T10:00:00Z' },
        ],
      }),
      (e) => e.code === 'INVALID_TIMESTAMP'
    );
  });

  await run('W2C_S59_T2_conversion_sum_conservation_across_models', false, async () => {
    const events = [
      { type: 'touch', user_id: 'u1', channel: 'ch1', timestamp: '2026-03-01T00:00:00Z' },
      { type: 'touch', user_id: 'u1', channel: 'ch2', timestamp: '2026-03-03T00:00:00Z' },
      { type: 'touch', user_id: 'u1', channel: 'ch3', timestamp: '2026-03-05T00:00:00Z' },
      { type: 'touch', user_id: 'u1', channel: 'ch4', timestamp: '2026-03-07T00:00:00Z' },
      { type: 'touch', user_id: 'u1', channel: 'ch5', timestamp: '2026-03-09T00:00:00Z' },
      { type: 'conversion', user_id: 'u1', revenue: 1000, timestamp: '2026-03-10T00:00:00Z' },
    ];
    for (const model of ['first_touch', 'last_touch', 'linear', 'time_decay', 'position_based']) {
      const res = await call('attribute_marketing_channels', { events, model });
      const sumRev = res.channels.reduce((s, c) => s + c.revenue, 0);
      assert.ok(Math.abs(sumRev - 1000) < 1e-6, `Model ${model} failed revenue conservation: ${sumRev}`);
    }
  });

  await run('W2C_S59_T3_malformed_utm_url_and_orphan_conversion', true, async () => {
    const res = await call('attribute_marketing_channels', {
      events: [
        { type: 'touch', user_id: 'u1', url: 'https://example.com/?utm_source=%ZZ', timestamp: '2026-03-01T00:00:00Z' },
        { type: 'conversion', user_id: 'u2', revenue: 250, timestamp: '2026-03-02T00:00:00Z' },
      ],
    });
    assert.equal(res.totals.revenue, 250);
    assert.ok(res.channels.some((c) => c.channel.includes('direct')));
  });

  await run('W2C_S59_T4_report_and_markdown_zero_host_tokens', true, async () => {
    const res = await call('attribute_marketing_channels', {
      events: [
        { type: 'touch', user_id: 'u1', channel: 'ads', timestamp: '2026-03-01T00:00:00Z' },
        { type: 'conversion', user_id: 'u1', revenue: 50, timestamp: '2026-03-02T00:00:00Z' },
      ],
    });
    assert.equal(res.tool, 'channel_attribution');
    const forbiddenRe = new RegExp('\\b' + ['d', 'sh'].join('') + '\\b|' + ['d', 'sh'].join('') + '[-_]|' + ['cor', 'dis'].join('') + '|affiliate', 'i');
    assert.ok(!forbiddenRe.test(JSON.stringify(res)));
    await assert.rejects(() => call('attribute_marketing_channels', { events_path: '../../etc/passwd' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-marketing-channel-attribution-engine', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
