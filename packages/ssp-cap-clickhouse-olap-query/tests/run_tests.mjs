#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { HARD_MAX_ROWS } from '../src/core/lib/config.js';
import { SqlGuardError } from '../src/core/lib/sql-guard.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-ch');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const CH_PASS = 'ch_ephemeral_secret_pw_6677';

function startMockClickHouse() {
  const state = { queries: 0, force401: false, lastMaxResultRows: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/ping') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('Ok.\n');
      }
      state.queries += 1;
      state.lastMaxResultRows = u.searchParams.get('max_result_rows');
      if (state.force401 || req.headers['x-clickhouse-key'] !== CH_PASS) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        return res.end(`Code: 516. DB::Exception: Authentication failed for password ${CH_PASS} (AUTHENTICATION_FAILED)`);
      }
      const sql = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (/SHOW DATABASES/i.test(sql)) {
        return res.end(JSON.stringify({ meta: [{ name: 'name', type: 'String' }], data: [{ name: 'default' }, { name: 'analytics' }], rows: 2 }));
      }
      if (/SHOW TABLES/i.test(sql)) {
        return res.end(JSON.stringify({ meta: [{ name: 'name', type: 'String' }], data: [{ name: 'events' }], rows: 1 }));
      }
      if (/DESCRIBE TABLE/i.test(sql)) {
        return res.end(JSON.stringify({ meta: [{ name: 'name', type: 'String' }, { name: 'type', type: 'String' }], data: [{ name: 'id', type: 'UInt64' }], rows: 1 }));
      }
      return res.end(JSON.stringify({
        meta: [{ name: 'delete', type: 'UInt64' }],
        data: [{ delete: 42 }],
        rows: 1,
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, state }));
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

const mock = await startMockClickHouse();
try {
  await runCase('e2e_loopback_ping_metadata_and_select', false, async () => {
    process.env.CLICKHOUSE_URL = mock.url;
    process.env.CLICKHOUSE_USER = 'readonly';
    process.env.CLICKHOUSE_PASSWORD = CH_PASS;

    const p = await tools.clickhouse_readonly_olap_query.handler({ action: 'ping' }, { dataDir, sandbox });
    assert.equal(p.data.alive, true);

    const dbs = await tools.clickhouse_readonly_olap_query.handler({ action: 'list_databases' }, { dataDir, sandbox });
    assert.equal(dbs.data.count, 2);

    const tbls = await tools.clickhouse_readonly_olap_query.handler({ action: 'list_tables', database: 'default' }, { dataDir, sandbox });
    assert.equal(tbls.data.count, 1);

    const desc = await tools.clickhouse_readonly_olap_query.handler({ action: 'describe_table', table: 'events' }, { dataDir, sandbox });
    assert.equal(desc.data.columns[0].name, 'id');
  });

  await runCase('W2D27_T1_sql_guard_blocks_ddl_stacked_and_file_table_func', true, async () => {
    const before = mock.state.queries;
    const blocked = [
      "SELECT * FROM url('http://169.254.169.254/latest')",
      'SELECT 1; DROP TABLE events',
      'WITH x AS (SELECT 1) INSERT INTO events SELECT * FROM x',
    ];
    for (const badSql of blocked) {
      await assert.rejects(
        () => tools.clickhouse_readonly_olap_query.handler({ action: 'query_readonly', sql: badSql, url: mock.url }, { dataDir, sandbox }),
        (err) => err instanceof SqlGuardError
      );
    }
    assert.equal(mock.state.queries, before, 'Blocked SQL statements must never reach ClickHouse');

    // Valid SELECT with backtick-quoted column named delete MUST pass
    const okRes = await tools.clickhouse_readonly_olap_query.handler(
      { action: 'query_readonly', sql: 'SELECT `delete` FROM events', url: mock.url },
      { dataDir, sandbox }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data.rows[0].delete, 42);
  });

  await runCase('W2D27_T2_unconfigured_url_fails_fast_no_vendor_leak', true, async () => {
    const oldUrl = process.env.CLICKHOUSE_URL;
    const oldHost = process.env.CLICKHOUSE_HOST;
    delete process.env.CLICKHOUSE_URL;
    delete process.env.CLICKHOUSE_HOST;
    try {
      await assert.rejects(
        () => tools.clickhouse_readonly_olap_query.handler({ action: 'query_readonly', sql: 'SELECT 1' }, { dataDir, sandbox }),
        (err) => err.code === 'E_NOT_CONFIGURED'
      );
    } finally {
      if (oldUrl !== undefined) process.env.CLICKHOUSE_URL = oldUrl;
      if (oldHost !== undefined) process.env.CLICKHOUSE_HOST = oldHost;
    }
  });

  await runCase('W2D27_T3_401_password_redaction_and_hard_max_rows', true, async () => {
    const clamped = await tools.clickhouse_readonly_olap_query.handler(
      { action: 'query_readonly', sql: 'SELECT `delete` FROM events', max_rows: 999999, url: mock.url },
      { dataDir, sandbox }
    );
    assert.equal(clamped.data.max_rows_applied, HARD_MAX_ROWS);

    mock.state.force401 = true;
    let caught = null;
    try {
      await tools.clickhouse_readonly_olap_query.handler(
        { action: 'query_readonly', sql: 'SELECT 1', url: mock.url },
        { dataDir, sandbox }
      );
    } catch (err) {
      caught = err;
    } finally {
      mock.state.force401 = false;
    }
    assert.ok(caught, 'Expected 401 ClickHouse error');
    assert.ok(!caught.message.includes(CH_PASS), 'CLICKHOUSE_PASSWORD must be redacted from 401 error');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-clickhouse-olap-query', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
