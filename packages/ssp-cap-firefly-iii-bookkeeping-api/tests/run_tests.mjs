#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { normalizePath } from '../src/core/src/client.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-firefly');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const PAT = 'ff3_ephemeral_pat_token_334455';

function startMock() {
  const state = { requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.headers.authorization !== `Bearer ${PAT}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: `Unauthenticated token ${req.headers.authorization || ''}` }));
      }
      if (u.pathname === '/api/v1/accounts' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: '1', attributes: { name: 'Checking', current_balance: '12500.00' } }] }));
      }
      if (u.pathname === '/api/v1/transactions' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'tx-10', attributes: { transactions: [{ date: '2026-12-01', description: 'Cloud Hosting', amount: '199.50' }] } }] }));
      }
      if (u.pathname === '/api/v1/summary/basic' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ 'net-worth-in-USD': { monetary_value: 12500 } }));
      }
      if (u.pathname === '/api/v1/transactions' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: { id: 'tx-11', type: 'transactions' } }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state })));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMock();
try {
  await runCase('e2e_loopback_accounts_transactions_export_and_create', false, async () => {
    process.env.FIREFLY_BASE_URL = mock.baseUrl;
    process.env.FIREFLY_API_TOKEN = PAT;

    const accts = await tool.handler({ action: 'list_accounts' }, { dataDir, sandbox });
    assert.equal(accts.data.data[0].id, '1');

    const exp = await tool.handler({ action: 'export_csv', out_path: 'reports/ledger.csv' }, { dataDir, sandbox });
    assert.equal(exp.data.row_count, 1);
    assert.ok(fs.readFileSync(path.join(dataDir, 'reports/ledger.csv'), 'utf8').includes('Cloud Hosting'));

    const created = await tool.handler({
      action: 'create_transaction',
      payload: { transactions: [{ type: 'withdrawal', date: '2026-12-20T10:00:00+08:00', amount: '88.50', description: 'Office Supplies' }] },
      approved: true,
    }, { dataDir, sandbox });
    assert.equal(created.data.data.id, 'tx-11');
  });

  await runCase('W2D21_T1_destructive_purge_destroy_blocked_by_policy', true, async () => {
    const before = mock.state.requests;
    assert.throws(() => normalizePath('/api/v1/data/purge'), (e) => e.code === 'ENDPOINT_FORBIDDEN');
    assert.throws(() => normalizePath('/data/destroy'), (e) => e.code === 'ENDPOINT_FORBIDDEN');
    assert.throws(() => normalizePath('/cron'), (e) => e.code === 'ENDPOINT_FORBIDDEN');
    await assert.rejects(
      () => tool.handler({ action: 'purge', approved: true }, { dataDir, sandbox }),
      (e) => e.code === 'ENDPOINT_FORBIDDEN'
    );
    await assert.rejects(
      () => tool.handler({ action: 'list_accounts', endpoint_path: '/api/v1/data/purge', approved: true }, { dataDir, sandbox }),
      (e) => e.code === 'ENDPOINT_FORBIDDEN'
    );
    assert.equal(mock.state.requests, before, 'Forbidden purge/destroy must never hit HTTP');
  });

  await runCase('W2D21_T2_401_redacts_pat_and_invalid_amount', true, async () => {
    process.env.FIREFLY_API_TOKEN = PAT;
    await assert.rejects(
      () => tool.handler({ action: 'create_transaction', payload: { amount: '-50.00' }, approved: true }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_AMOUNT'
    );
    await assert.rejects(
      () => tool.handler({ action: 'create_transaction', payload: { amount: 'NaN' }, approved: true }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_AMOUNT'
    );

    const wrongPat = 'ff3_wrong_secret_pat_999';
    process.env.FIREFLY_API_TOKEN = wrongPat;
    let caught = null;
    try {
      await tool.handler({ action: 'list_accounts', base_url: mock.baseUrl }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.code, 'AUTH_FAILED');
    assert.ok(!caught.message.includes(wrongPat), 'FIREFLY_API_TOKEN must be redacted on 401');
  });

  await runCase('W2D21_T3_export_path_traversal_blocked', true, async () => {
    process.env.FIREFLY_API_TOKEN = PAT;
    await assert.rejects(
      () => tool.handler({ action: 'export_csv', out_path: '../../escape.csv' }, { dataDir, sandbox }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-firefly-iii-bookkeeping-api', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
