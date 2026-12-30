#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-disaster');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

function startMock() {
  const state = { nmc503: false };
  const server = http.createServer((req, res) => {
    if (req.url === '/usgs/earthquakes.geojson') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        type: 'FeatureCollection',
        metadata: { generated: Date.now() },
        features: [
          { id: 'us7000mock1', properties: { mag: 6.2, place: '120km E of Sendai, Japan', updated: Date.now() }, geometry: { coordinates: [142.3, 38.2, 35] } },
          { id: 'us7000low', properties: { mag: 2.1, place: 'Minor tremor', updated: Date.now() }, geometry: { coordinates: [140.0, 35.0, 10] } },
        ],
      }));
    }
    if (req.url === '/noaa/alerts.atom') {
      res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
      return res.end(`<?xml version="1.0"?><feed><entry><id>urn:uuid:noaa-1</id><title>Pacific Tsunami Information</title><updated>2026-12-20T00:00:00Z</updated><link rel="related" title="CapXML document" href="http://127.0.0.1/cap/1.xml"/></entry></feed>`);
    }
    if (req.url === '/nmc/alerts.json') {
      if (state.nmc503) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        return res.end('Service Unavailable');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { page: { list: [{ alertid: 'nmc-001', title: '暴雨红色预警', pic: 'p0002001.png', issuetime: '2026/12/20 10:00' }] } } }));
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    resolve({
      server,
      overrides: {
        usgs: `${origin}/usgs/earthquakes.geojson`,
        noaa: `${origin}/noaa/alerts.atom`,
        nmc: `${origin}/nmc/alerts.json`,
      },
      state,
    });
  }));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('W2D33_T1_dedupe_suppresses_repeat_event_across_polls', true, async () => {
    const poll1 = await tool.handler({
      action: 'fetch_alerts',
      sources: ['usgs', 'noaa'],
      min_magnitude: 4,
      source_url_overrides: mock.overrides,
    }, { dataDir, sandbox });
    assert.equal(poll1.ok, true);
    assert.equal(poll1.alerts.length, 2);
    assert.equal(poll1.source_errors.length, 0);
    assert.ok(fs.existsSync(path.join(dataDir, 'disaster-alerts', 'seen.json')));

    const poll2 = await tool.handler({
      action: 'fetch_alerts',
      sources: ['usgs', 'noaa'],
      min_magnitude: 4,
      source_url_overrides: mock.overrides,
    }, { dataDir, sandbox });
    assert.equal(poll2.ok, true);
    assert.equal(poll2.alerts.length, 0, 'Second poll must deduplicate identical events');
    assert.equal(poll2.deduplicated_count, 2);
  });

  await runCase('W2D33_T2_malformed_xml_xxe_and_nan_magnitude', true, async () => {
    const xxeXml = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><feed><entry><id>e1</id><title>Alert &xxe;</title><updated>2026-12-20T00:00:00Z</updated></entry></feed>`;
    const parsedAtom = await tool.handler({ action: 'parse_atom_feed', raw_payload: xxeXml }, { dataDir, sandbox });
    assert.equal(parsedAtom.ok, true);
    assert.equal(parsedAtom.xxe_doctype_stripped, true);
    assert.ok(!JSON.stringify(parsedAtom).includes('root:x:0:0'));

    const dirtyGeo = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { id: 'bad-null', properties: { mag: null, place: 'Unknown' }, geometry: { coordinates: [] } },
        { id: 'good-5', properties: { mag: 5.5, place: 'Chile Coast', updated: Date.now() }, geometry: { coordinates: [-71.5, -33.0] } },
      ],
    });
    const parsedUsgs = await tool.handler({ action: 'parse_usgs_geojson', raw_payload: dirtyGeo, min_magnitude: 4 }, { dataDir, sandbox });
    assert.equal(parsedUsgs.ok, true);
    assert.equal(parsedUsgs.alerts.length, 1);
    assert.equal(parsedUsgs.alerts[0].id, 'usgs:good-5');
  });

  await runCase('W2D33_T3_partial_source_503_does_not_drop_healthy_source', true, async () => {
    // Clear seen file so USGS emits fresh alert alongside NMC 503 error
    fs.rmSync(path.join(dataDir, 'disaster-alerts', 'seen.json'), { force: true });
    mock.state.nmc503 = true;
    try {
      const res = await tool.handler({
        action: 'fetch_alerts',
        sources: ['usgs', 'nmc'],
        min_magnitude: 4,
        source_url_overrides: mock.overrides,
      }, { dataDir, sandbox });
      assert.equal(res.ok, true);
      assert.equal(res.alerts.length, 1);
      assert.equal(res.alerts[0].source, 'usgs');
      assert.equal(res.source_errors.length, 1);
      assert.equal(res.source_errors[0].source, 'nmc');
      assert.ok(/503/.test(res.source_errors[0].error));
    } finally { mock.state.nmc503 = false; }
  });

  await runCase('sandbox_traversal_rejected', true, async () => {
    await assert.rejects(
      () => tool.handler({ path: '../../etc/passwd' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-global-disaster-alert-feed', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
