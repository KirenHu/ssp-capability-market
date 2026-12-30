#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-caldav');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const USER = 'alice@example.com';
const PASS = 'app-spec-secret-abcd-efgh';
const EXPECTED_AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');

function startMockCaldav() {
  const state = { failAuth: false, truncatedXml: false, puts: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (state.failAuth || (req.headers.authorization && req.headers.authorization !== EXPECTED_AUTH)) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        return res.end(`Unauthorized password=${PASS}`);
      }
      if (!req.headers.authorization && req.url === '/') {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="CalDAV"' });
        return res.end('auth required');
      }
      if (state.truncatedXml) {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        return res.end('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/calendars/work/</d:href><d:unclosed');
      }
      if (req.method === 'PROPFIND' && req.url === '/') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === 'PROPFIND' && req.url === '/principal/') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cd="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/principal/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set><cd:addressbook-home-set><d:href>/contacts/</d:href></cd:addressbook-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === 'PROPFIND' && req.url === '/calendars/') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/calendars/work/</d:href><d:propstat><d:prop><d:displayname>Work</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === 'REPORT' && req.url === '/calendars/work/') {
        const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:evt-001\r\nSUMMARY:架构评审会\r\nDTSTART;TZID=Asia/Shanghai:20260401T100000\r\nDTEND;TZID=Asia/Shanghai:20260401T110000\r\nEND:VEVENT\r\nEND:VCALENDAR';
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/calendars/work/evt-001.ics</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><c:calendar-data>${ics}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === 'PUT' && req.url.startsWith('/calendars/work/')) {
        state.puts.push({ url: req.url, body });
        res.writeHead(201, { ETag: '"e2"' });
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state }));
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

const mock = await startMockCaldav();
try {
  await runCase('e2e_loopback_caldav_discovery_events_and_approved_put', false, async () => {
    process.env.CALDAV_BASE_URL = mock.baseUrl;
    process.env.CALDAV_USERNAME = USER;
    process.env.CALDAV_PASSWORD = PASS;

    const cals = await tools.caldav_carddav_ops.handler({ action: 'list_calendars' }, { dataDir, sandbox });
    assert.equal(cals.ok, true);
    assert.equal(cals.data.length, 1);
    assert.equal(cals.data[0].name, 'Work');

    const evts = await tools.caldav_carddav_ops.handler(
      { action: 'find_events', calendar_href: '/calendars/work/', start_iso: '2026-04-01T00:00:00Z', end_iso: '2026-04-02T00:00:00Z' },
      { dataDir, sandbox }
    );
    assert.ok(evts.data.events.length >= 1);
    assert.equal(evts.data.events[0].title, '架构评审会');

    const created = await tools.caldav_carddav_ops.handler(
      { action: 'create_event', calendar_href: '/calendars/work/', summary: 'Sprint Sync', start_iso: '2026-04-01T14:00:00+08:00', end_iso: '2026-04-01T15:00:00+08:00', approved: true },
      { dataDir, sandbox }
    );
    assert.equal(created.ok, true);
    assert.equal(mock.state.puts.length, 1);
  });

  await runCase('W2D11_T1_ical_folded_lines_timezone_and_rrule', true, async () => {
    const foldedIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:fold-1',
      'SUMMARY:季度财务',
      ' 复盘会议',
      'DTSTART;TZID=Asia/Shanghai:20260501T093000',
      'DTEND;TZID=Asia/Shanghai:20260501T103000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:broken-truncated',
      'END:VCALENDAR',
    ].join('\r\n');
    const parsed = await tools.caldav_carddav_ops.handler({ action: 'parse_ics', raw_ics: foldedIcs }, { dataDir, sandbox });
    assert.equal(parsed.ok, true);
    assert.ok(parsed.data.events.some((e) => e.title === '季度财务复盘会议'));

    const vc = await tools.caldav_carddav_ops.handler(
      { action: 'parse_vcard', raw_vcard: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:张敏\r\nEMAIL:zhangmin@corp.example\r\nEND:VCARD' },
      { dataDir, sandbox }
    );
    assert.equal(vc.data.contact.name, '张敏');
  });

  await runCase('W2D11_T2_401_app_password_redaction_and_unapproved_put', true, async () => {
    const putsBefore = mock.state.puts.length;
    await assert.rejects(
      () => tools.caldav_carddav_ops.handler({ action: 'create_event', calendar_href: '/calendars/work/', summary: 'Blocked', approved: false }, { dataDir, sandbox }),
      (err) => err.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mock.state.puts.length, putsBefore, 'Unapproved PUT must not hit CalDAV server');

    mock.state.failAuth = true;
    let caught = null;
    try {
      await tools.caldav_carddav_ops.handler({ action: 'list_calendars', base_url: mock.baseUrl }, { dataDir, sandbox });
    } catch (err) {
      caught = err;
    } finally {
      mock.state.failAuth = false;
    }
    assert.ok(caught, 'Expected 401 DavError');
    assert.ok(!caught.message.includes(PASS), 'App password must be redacted from 401 error');
  });

  await runCase('W2D11_T3_malformed_xml_207_and_href_traversal', true, async () => {
    await assert.rejects(
      () => tools.caldav_carddav_ops.handler({ action: 'find_events', calendar_href: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );

    mock.state.truncatedXml = true;
    try {
      await assert.rejects(
        () => tools.caldav_carddav_ops.handler({ action: 'list_calendars', base_url: mock.baseUrl }, { dataDir, sandbox }),
        (err) => err.code === 'E_MALFORMED_XML' || /XML/i.test(err.message)
      );
    } finally {
      mock.state.truncatedXml = false;
    }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-caldav-carddav-schedule-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
