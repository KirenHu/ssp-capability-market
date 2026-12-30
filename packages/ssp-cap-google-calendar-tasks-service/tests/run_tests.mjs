#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-gcal');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const CLIENT_SECRET = 'gsec_ephemeral_secret_991122';
const REFRESH_TOKEN = '1//mock_refresh_token_secret_7766';
const ACCESS_TOKEN = 'ya29.mock_access_token_xyz';

function startMock() {
  const state = { failGrant: false, writeCalls: 0, httpCalls: 0 };
  const server = http.createServer((req, res) => {
    state.httpCalls += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://127.0.0.1');

      if (u.pathname === '/token' && req.method === 'POST') {
        if (state.failGrant) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant', error_description: `Bad secret ${CLIENT_SECRET} / ${REFRESH_TOKEN}` }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600, token_type: 'Bearer' }));
      }
      if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
      }
      if (u.pathname === '/calendar/v3/users/me/calendarList') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ id: 'primary', summary: 'Work Calendar' }] }));
      }
      if (u.pathname === '/calendar/v3/calendars/primary/events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ id: 'evt-1', summary: 'Q4 Review', start: { dateTime: '2026-03-08T10:00:00-04:00' } }] }));
      }
      if (u.pathname === '/calendar/v3/calendars/primary/events' && req.method === 'POST') {
        state.writeCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'evt-2', summary: JSON.parse(bodyStr).summary }));
      }
      if (u.pathname === '/tasks/v1/users/@me/lists') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ id: 'tl-1', title: 'Engineering' }] }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    resolve({
      server,
      overrides: { tokenUrl: `${origin}/token`, calendarBaseUrl: `${origin}/calendar/v3`, tasksBaseUrl: `${origin}/tasks/v1` },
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
  await runCase('e2e_loopback_oauth_refresh_calendar_and_tasks', false, async () => {
    process.env.GOOGLE_CLIENT_ID = 'mock-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = CLIENT_SECRET;
    fs.writeFileSync(path.join(dataDir, 'google-tokens.json'), JSON.stringify({ refresh_token: REFRESH_TOKEN, expires_at: 0 }));

    const cals = await tool.handler({ action: 'list_calendars', endpoint_overrides: mock.overrides }, { dataDir, sandbox });
    assert.equal(cals.ok, true);
    assert.equal(cals.data.items[0].id, 'primary');

    const evts = await tool.handler({
      action: 'list_events',
      calendar_id: 'primary',
      time_min: '2026-03-08T00:00:00Z',
      time_max: '2026-03-09T00:00:00Z',
      time_zone: 'America/New_York',
      endpoint_overrides: mock.overrides,
    }, { dataDir, sandbox });
    assert.equal(evts.data.items[0].id, 'evt-1');

    const tls = await tool.handler({ action: 'list_tasklists', endpoint_overrides: mock.overrides }, { dataDir, sandbox });
    assert.equal(tls.data.items[0].id, 'tl-1');

    const created = await tool.handler({
      action: 'create_event',
      calendar_id: 'primary',
      payload: { summary: 'Sprint Sync' },
      approved: true,
      endpoint_overrides: mock.overrides,
    }, { dataDir, sandbox });
    assert.equal(created.data.id, 'evt-2');
  });

  await runCase('W2D13_T1_oauth_invalid_grant_redacts_client_secret', true, async () => {
    fs.writeFileSync(path.join(dataDir, 'google-tokens.json'), JSON.stringify({ refresh_token: REFRESH_TOKEN, expires_at: 0 }));
    mock.state.failGrant = true;
    let caught = null;
    try {
      await tool.handler({ action: 'list_calendars', endpoint_overrides: mock.overrides }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.failGrant = false; }
    assert.ok(caught);
    assert.equal(caught.code, 'invalid_grant');
    assert.ok(!caught.message.includes(CLIENT_SECRET), 'GOOGLE_CLIENT_SECRET must be redacted');
    assert.ok(!caught.message.includes(REFRESH_TOKEN), 'refresh_token must be redacted');
  });

  await runCase('W2D13_T2_timezone_dst_and_inverted_range', true, async () => {
    const before = mock.state.httpCalls;
    await assert.rejects(
      () => tool.handler({
        action: 'list_events',
        time_min: '2026-06-10T00:00:00Z',
        time_max: '2026-06-01T00:00:00Z',
        endpoint_overrides: mock.overrides,
      }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_TIME_RANGE'
    );
    await assert.rejects(
      () => tool.handler({
        action: 'list_events',
        time_zone: 'Mars/Olympus_Mons',
        endpoint_overrides: mock.overrides,
      }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_TIMEZONE'
    );
    assert.equal(mock.state.httpCalls, before, 'Invalid range/tz must fail before HTTP call');
  });

  await runCase('W2D13_T3_unapproved_write_and_calendar_id_traversal', true, async () => {
    const before = mock.state.writeCalls;
    await assert.rejects(
      () => tool.handler({ action: 'create_event', calendar_id: 'primary', payload: { summary: 'X' }, approved: false, endpoint_overrides: mock.overrides }, { dataDir, sandbox }),
      (e) => e.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.writeCalls, before);

    await assert.rejects(
      () => tool.handler({ action: 'list_events', calendar_id: '../../etc', endpoint_overrides: mock.overrides }, { dataDir, sandbox }),
      (e) => e.code === 'E_INVALID_INPUT'
    );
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
console.log(JSON.stringify({ service_id: 'ssp-cap-google-calendar-tasks-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
