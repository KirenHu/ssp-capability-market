#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, runStandaloneCliHeadless } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-sap');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const USER = 'DEVELOPER';
const PASS = 'SapMockPass_2026_NoLeak!';
const EXPECTED_AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');

function startMockSapAdt() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.authorization !== EXPECTED_AUTH) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      return res.end(`401 Unauthorized for ${req.headers.authorization || ''}`);
    }
    if (u.pathname === '/sap/bc/adt/repository/informationsystem/search') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(
        '<?xml version="1.0" encoding="utf-8"?><adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core"><adtcore:objectReference adtcore:name="ZFI_INVOICE_SYNC"/></adtcore:objectReferences>'
      );
    }
    if (u.pathname === '/sap/bc/adt/programs/programs/ZFI_INVOICE_SYNC/source/main') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end("REPORT zfi_invoice_sync.\n* 财务凭证同步 — Prüfung\nWRITE: / 'OK'.\n");
    }
    if (u.pathname === '/sap/bc/adt/cts/transportrequests/DEVK900123') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(
        '<?xml version="1.0" encoding="utf-8"?><tm:root xmlns:tm="http://www.sap.com/cts/adt/tm"><tm:abap_object tm:name="ZFI_INVOICE_SYNC"/></tm:root>'
      );
    }
    if (u.pathname === '/sap/bc/adt/cts/transportrequests/DEVK999BAD') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<?xml version="1.0"?><tm:root><tm:abap_object tm:name="TRUNCATED');
    }
    res.writeHead(404);
    res.end('Not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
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

const mock = await startMockSapAdt();
try {
  process.env.SAP_ADT_BASE_URL = mock.baseUrl;
  process.env.SAP_USERNAME = USER;
  process.env.SAP_PASSWORD = PASS;
  process.env.SAP_CLIENT = '100';

  await runCase('e2e_loopback_sap_adt_search_fetch_and_tr_inspect', false, async () => {
    const search = await tool.handler({ action: 'adt_search', object_name: 'ZFI*' }, { dataDir, sandbox });
    assert.equal(search.ok, true);
    assert.deepEqual(search.data.objects, ['ZFI_INVOICE_SYNC']);

    const src = await tool.handler({ action: 'adt_fetch_source', object_name: 'ZFI_INVOICE_SYNC' }, { dataDir, sandbox });
    assert.match(src.data.source, /财务凭证同步/);

    const tr = await tool.handler({ action: 'adt_transport_inspect', transport_id: 'DEVK900123' }, { dataDir, sandbox });
    assert.deepEqual(tr.data.objects, ['ZFI_INVOICE_SYNC']);
  });

  await runCase('W2B13_T1_abap_diff_crlf_unicode_and_empty', true, async () => {
    const before = "REPORT ztest.\r\n* Prüfung 中文注释\r\nWRITE / 'V1'.\r\n";
    const after = "REPORT ztest.\n* Prüfung 中文注释\nWRITE / 'V2'.\n";
    const d = await tool.handler({ action: 'diff_abap_sources', before_source: before, after_source: after }, { dataDir, sandbox });
    assert.equal(d.ok, true);
    assert.equal(d.data.identical, false);
    assert.equal(d.data.added_lines, 1);
    assert.equal(d.data.removed_lines, 1);
    assert.match(d.data.unified_patch, /Prüfung 中文注释/);

    const same = await tool.handler({ action: 'diff_abap_sources', before_source: before, after_source: before.replace(/\r\n/g, '\n') }, { dataDir, sandbox });
    assert.equal(same.data.identical, true);

    const empty = await tool.handler({ action: 'diff_abap_sources', before_source: '', after_source: '' }, { dataDir, sandbox });
    assert.equal(empty.data.identical, true);
    assert.equal(empty.data.added_lines, 0);
  });

  await runCase('W2B13_T2_adt_401_and_malformed_xml', true, async () => {
    const badPass = 'WrongSapSecret_LeakCheck_999';
    process.env.SAP_PASSWORD = badPass;
    let err401 = null;
    try {
      await tool.handler({ action: 'adt_search', object_name: 'Z*' }, { dataDir, sandbox });
    } catch (e) {
      err401 = e;
    } finally {
      process.env.SAP_PASSWORD = PASS;
    }
    assert.ok(err401);
    assert.equal(err401.status, 401);
    assert.ok(!err401.message.includes(badPass), 'SAP password must not leak');

    await assert.rejects(
      () => tool.handler({ action: 'adt_transport_inspect', transport_id: 'DEVK999BAD' }, { dataDir, sandbox }),
      (err) => err.code === 'E_MALFORMED_XML'
    );
  });

  await runCase('W2B13_T3_home_dir_confinement_no_host_scan', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'list_configs', home_dir: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    const imp = runStandaloneCliHeadless(['import'], dataDir);
    assert.equal(imp.exit_code, 0);
    assert.match(imp.stdout, /未发现|0 个/);
  });

  await runCase('W2B13_T4_cli_version_and_no_browser_spawn', true, async () => {
    const ver = runStandaloneCliHeadless(['--version'], dataDir);
    assert.equal(ver.exit_code, 0);
    assert.match(ver.stdout, /^\d+\.\d+\.\d+/);
    const cfg = await tool.handler({ action: 'list_configs' }, { dataDir, sandbox });
    assert.equal(cfg.ok, true);
    assert.equal(cfg.data.home_dir, dataDir);
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-sap-abap-shadow-diff',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
