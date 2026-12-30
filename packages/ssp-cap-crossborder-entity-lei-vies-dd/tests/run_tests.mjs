#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-entitydd');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const LEI_ACTIVE = '529900T8BM49AURSDO55';
const LEI_LAPSED = '529900LAPSED00000099';

function makeRecord(lei, name, regStatus, entityStatus = 'ACTIVE') {
  return {
    type: 'lei-records',
    id: lei,
    attributes: {
      lei,
      entity: {
        legalName: { name },
        legalAddress: { country: 'DE', city: 'Munich', addressLines: ['Main St 1'], postalCode: '80331' },
        registeredAs: 'HRB 12345',
        registeredAt: { id: 'RA000258' },
        legalForm: { id: '2HBR' },
        status: entityStatus,
      },
      registration: {
        status: regStatus,
        lastUpdateDate: '2026-01-15T00:00:00Z',
        nextRenewalDate: regStatus === 'LAPSED' ? '2023-01-01T00:00:00Z' : '2027-01-15T00:00:00Z',
        initialRegistrationDate: '2018-01-15T00:00:00Z',
      },
    },
  };
}

function startMockGleifVies() {
  const state = { viesMode: 'valid' };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/v1/lei-records') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.api+json' });
      return res.end(JSON.stringify({ data: [makeRecord(LEI_ACTIVE, 'Example Robotics GmbH', 'ISSUED')] }));
    }
    if (u.pathname === `/api/v1/lei-records/${LEI_ACTIVE}`) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.api+json' });
      return res.end(JSON.stringify({ data: makeRecord(LEI_ACTIVE, 'Example Robotics GmbH', 'ISSUED') }));
    }
    if (u.pathname === `/api/v1/lei-records/${LEI_LAPSED}`) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.api+json' });
      return res.end(JSON.stringify({ data: makeRecord(LEI_LAPSED, 'Old Shell GmbH', 'LAPSED') }));
    }
    if (u.pathname.includes('/direct-parent') || u.pathname.includes('/ultimate-parent') || u.pathname.includes('/direct-children')) {
      res.writeHead(404);
      return res.end();
    }
    if (u.pathname.startsWith('/api/v1/registration-authorities')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { attributes: { localName: 'Handelsregister', internationalName: 'Commercial Register' } } }));
    }
    if (u.pathname.startsWith('/vies/ms/')) {
      if (state.viesMode === '503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ valid: false, userError: 'MS_UNAVAILABLE' }));
      }
      if (state.viesMode === 'ms_unavailable') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ isValid: false, userError: 'MS_UNAVAILABLE', requestDate: '2026-04-01' }));
      }
      if (state.viesMode === '502_html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html>502 Bad Gateway</html>');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ isValid: true, name: 'Example Robotics GmbH', address: 'Munich', requestDate: '2026-04-01' }));
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, gleifBase: `${origin}/api/v1`, viesBase: `${origin}/vies`, state });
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

const mock = await startMockGleifVies();
try {
  await runCase('e2e_loopback_gleif_search_dossier_and_vies_valid', false, async () => {
    const search = await tools.crossborder_entity_dd_verify.handler(
      { action: 'search_lei', query: 'Example Robotics GmbH', country_code: 'DE', gleif_base_url: mock.gleifBase },
      { dataDir, sandbox }
    );
    assert.equal(search.data.candidates.length, 1);

    const dossier = await tools.crossborder_entity_dd_verify.handler(
      { action: 'build_dossier', lei: LEI_ACTIVE, vat_number: 'DE811907980', gleif_base_url: mock.gleifBase, vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(dossier.data.found, true);
    assert.ok(dossier.data.markdown.includes('Example Robotics GmbH'));

    const vat = await tools.crossborder_entity_dd_verify.handler(
      { action: 'check_eu_vat', country_code: 'DE', vat_number: 'DE811907980', vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(vat.data.status, 'valid');
  });

  await runCase('W2D23_T1_vies_member_state_unavailable_never_passes', true, async () => {
    mock.state.viesMode = 'ms_unavailable';
    const r1 = await tools.crossborder_entity_dd_verify.handler(
      { action: 'check_eu_vat', country_code: 'DE', vat_number: 'DE811907980', vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(r1.data.status, 'unavailable');

    mock.state.viesMode = '503';
    const r2 = await tools.crossborder_entity_dd_verify.handler(
      { action: 'check_eu_vat', country_code: 'DE', vat_number: 'DE811907980', vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(r2.data.status, 'error');
    assert.notEqual(r2.data.status, 'valid');
    mock.state.viesMode = 'valid';
  });

  await runCase('W2D23_T2_invalid_lei_format_and_lapsed_status', true, async () => {
    await assert.rejects(
      () => tools.crossborder_entity_dd_verify.handler({ action: 'build_dossier', lei: 'BAD_LEI', gleif_base_url: mock.gleifBase }, { dataDir, sandbox }),
      (err) => err.code === 'E_INVALID_LEI'
    );

    const lapsed = await tools.crossborder_entity_dd_verify.handler(
      { action: 'build_dossier', lei: LEI_LAPSED, gleif_base_url: mock.gleifBase, vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(lapsed.data.found, true);
    assert.ok(lapsed.data.assessment.worst !== 'clear', 'LAPSED entity must be flagged with non-clear severity');
  });

  await runCase('W2D23_T3_non_eu_country_code_and_xml_502', true, async () => {
    const nonEu = await tools.crossborder_entity_dd_verify.handler(
      { action: 'check_eu_vat', country_code: 'XX', vat_number: '123456', vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(nonEu.data.status, 'unsupported');

    mock.state.viesMode = '502_html';
    const bad502 = await tools.crossborder_entity_dd_verify.handler(
      { action: 'check_eu_vat', country_code: 'DE', vat_number: 'DE811907980', vies_base_url: mock.viesBase },
      { dataDir, sandbox }
    );
    assert.equal(bad502.data.status, 'error');
    mock.state.viesMode = 'valid';
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-crossborder-entity-lei-vies-dd', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
