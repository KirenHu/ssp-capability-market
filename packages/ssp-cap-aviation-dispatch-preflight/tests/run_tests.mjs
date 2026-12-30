#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-aviation');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

function startMockAviation() {
  const state = { route403: false, emptyWeatherNotam: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/data/metar') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      if (state.emptyWeatherNotam) return res.end('{}');
      return res.end('METAR ZBAA 010600Z 18005MPS CAVOK 18/05 Q1016 NOSIG\nMETAR ZSPD 010600Z 12006MPS 9999 FEW030 20/12 Q1014 NOSIG\n');
    }
    if (u.pathname === '/api/data/taf') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      if (state.emptyWeatherNotam) return res.end('{}');
      return res.end('TAF ZBAA 010500Z 0106/0212 18006MPS CAVOK\nTAF ZSPD 010500Z 0106/0212 12006MPS 8000 SCT030\n');
    }
    if (u.pathname === '/api/data/isigmet') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('[]');
    }
    if (u.pathname === '/api/data/airport') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([
        { icaoId: 'ZBAA', lat: 40.08, lon: 116.58 },
        { icaoId: 'ZSPD', lat: 31.14, lon: 121.81 },
        { icaoId: 'ZSNJ', lat: 31.74, lon: 118.86 },
      ]));
    }
    if (u.pathname.startsWith('/notams')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (state.emptyWeatherNotam) {
        return res.end('<html><body><script>var INITIAL = {"success":true,"notams":[{"id":"A9999/26","location":"ZBAA","text":"A) ZBAA B) INVALIDDATE C) BADDATE\\nE) MALFORMED DATE TEST"}]};</script></body></html>');
      }
      return res.end('<html><body><script>var INITIAL = {"success":true,"notams":[{"id":"A0101/26","location":"ZBAA","text":"Q) ZBPE/QMRLC/IV/NBO/A/000/999/4005N11635E005\\nA) ZBAA B) 2604010000 C) 2604302359\\nE) RWY 18L/36R CLSD FOR MAINT"}]};</script></body></html>');
    }
    if (u.pathname.startsWith('/route')) {
      if (state.route403) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body><table><tr><td>ZBAA</td><td>ZSPD</td><td>RENOB W40 YQG A593 PIX</td></tr></table></body></html>');
    }
    if (u.pathname.startsWith('/forecast')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ hourly: { time: [], visibility: [], wind_speed_10m: [] } }));
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({
        server,
        overrides: {
          weather_base_url: `${origin}/api/data`,
          notam_base_url: `${origin}/notams`,
          route_base_url: `${origin}/route`,
          forecast_base_url: `${origin}/forecast`,
        },
        state,
      });
    });
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockAviation();
try {
  await runCase('e2e_loopback_briefing_and_parse_input', false, async () => {
    const parsed = await tools.aviation_dispatch_preflight.handler(
      { action: 'parse_flight_input', flight_or_route: 'ZBAA-ZSPD' },
      { dataDir, sandbox }
    );
    assert.equal(parsed.data.depIcao, 'ZBAA');
    assert.equal(parsed.data.arrIcao, 'ZSPD');

    const br = await tools.aviation_dispatch_preflight.handler(
      { action: 'prepare_briefing', flight_or_route: 'ZBAA-ZSPD', endpoint_overrides: mock.overrides },
      { dataDir, sandbox }
    );
    assert.equal(br.ok, true);
    assert.equal(br.data.windy.status, 'skipped');
    assert.ok(br.data.markdown.includes('ZBAA'));
    assert.ok(br.data.markdown.includes('ZSPD'));
  });

  await runCase('W2D32_T1_windy_headless_disabled_and_invalid_icao', true, async () => {
    await assert.rejects(
      () => tools.aviation_dispatch_preflight.handler({ action: 'prepare_briefing', flight_or_route: '../../etc' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tools.aviation_dispatch_preflight.handler({ action: 'prepare_briefing', departure_icao: 'Z1!@', arrival_icao: 'ZSPD' }, { dataDir, sandbox }),
      /Invalid|ICAO/i
    );
    assert.equal(fs.existsSync(path.join(process.cwd(), 'src/core/lib/windy.js')), false);
  });

  await runCase('W2D32_T2_upstream_403_degrades_to_route_memory', true, async () => {
    const dispatchDir = path.join(dataDir, 'dispatch');
    fs.mkdirSync(dispatchDir, { recursive: true });
    fs.writeFileSync(
      path.join(dispatchDir, 'route-memory.json'),
      JSON.stringify({
        version: 2,
        scope: 'departure-arrival-pair',
        plans: {
          'ZBAA|ZSPD': {
            dep: 'ZBAA',
            arr: 'ZSPD',
            updatedAt: '2026-04-01T00:00:00Z',
            routes: [{ route: 'RENOB W40 YQG A593 PIX', waypoints: ['RENOB', 'YQG', 'PIX'], count: 5, firstSeen: '2026-03-01T00:00:00Z', lastSeen: '2026-04-01T00:00:00Z' }],
          },
        },
      }),
      'utf8'
    );
    mock.state.route403 = true;
    try {
      const br = await tools.aviation_dispatch_preflight.handler(
        { action: 'prepare_briefing', departure_icao: 'ZBAA', arrival_icao: 'ZSPD', flight_no: 'CA1501', endpoint_overrides: mock.overrides },
        { dataDir, sandbox }
      );
      assert.equal(br.ok, true);
      assert.ok(br.data.route.plan.status === 'memory' || br.data.route.text.includes('RENOB') || br.data.sources.some((s) => s.id === 'route' && s.status !== 'ok'));
    } finally {
      mock.state.route403 = false;
    }
  });

  await runCase('W2D32_T3_malformed_metar_notam_payload', true, async () => {
    mock.state.emptyWeatherNotam = true;
    try {
      const br = await tools.aviation_dispatch_preflight.handler(
        { action: 'prepare_briefing', departure_icao: 'ZBAA', arrival_icao: 'ZSPD', endpoint_overrides: mock.overrides },
        { dataDir, sandbox }
      );
      assert.equal(br.ok, true);
      assert.ok(typeof br.data.markdown === 'string' && br.data.markdown.length > 0);
      assert.ok(br.data.sources.some((s) => s.id === 'metar' && s.status === 'error'), 'Missing METAR must be explicitly reported');
    } finally {
      mock.state.emptyWeatherNotam = false;
    }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-aviation-dispatch-preflight', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
