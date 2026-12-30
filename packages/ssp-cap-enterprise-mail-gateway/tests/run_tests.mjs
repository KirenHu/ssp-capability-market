#!/usr/bin/env node
import '../src/lib/quiet_sqlite.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { Drafts } from '../src/core/lib/drafts.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-mail');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const SMTP_PASS = 'SmtpSecret_2026_NoLeak!';

function startMockSmtp() {
  const state = { force535: false, received: [] };
  const server = net.createServer((sock) => {
    let inData = false;
    let buf = '';
    let dataLines = [];
    sock.write('220 mock-smtp.local ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            state.received.push(dataLines.join('\r\n'));
            dataLines = [];
            sock.write('250 2.0.0 OK queued\r\n');
          } else {
            dataLines.push(line);
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          sock.write('250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          if (state.force535) {
            const payload = line.split(' ')[2] || '';
            const decoded = Buffer.from(payload, 'base64').toString('utf8').replace(/\0/g, ' ');
            sock.write(`535 5.7.8 Authentication failed for ${decoded}\r\n`);
          } else {
            sock.write('235 2.7.0 Authentication successful\r\n');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          sock.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          sock.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, state });
    });
  });
}

function startMockImap() {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN LIST-EXTENDED SPECIAL-USE] Mock IMAP Ready\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const parts = line.split(' ');
        const tag = parts[0];
        const cmd = (parts[1] || '').toUpperCase();
        if (cmd === 'CAPABILITY') {
          sock.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN SPECIAL-USE\r\n');
          sock.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (cmd === 'LOGIN') {
          sock.write(`${tag} OK LOGIN completed\r\n`);
        } else if (cmd === 'LIST') {
          sock.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
          sock.write('* LIST (\\HasNoChildren \\Sent) "/" "Sent"\r\n');
          sock.write(`${tag} OK LIST completed\r\n`);
        } else if (cmd === 'STATUS') {
          const box = parts[2] || '"INBOX"';
          sock.write(`* STATUS ${box} (MESSAGES 3 UNSEEN 1)\r\n`);
          sock.write(`${tag} OK STATUS completed\r\n`);
        } else if (cmd === 'LOGOUT') {
          sock.write('* BYE Mock IMAP logging out\r\n');
          sock.write(`${tag} OK LOGOUT completed\r\n`);
          sock.end();
        } else {
          sock.write(`${tag} OK ${cmd} completed\r\n`);
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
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

const mockSmtp = await startMockSmtp();
const mockImap = await startMockImap();
try {
  process.env.MAIL_PASSWORD = SMTP_PASS;

  await runCase('e2e_loopback_smtp_send_imap_folders_and_drafts', false, async () => {
    const draft = await tools.mail_parse_compose_and_draft.handler(
      { action: 'create_draft', to: ['finance@corp.test'], subject: 'Monthly Close', markdown_body: '# Close\nAll **balanced**.' },
      { dataDir, sandbox }
    );
    assert.equal(draft.ok, true);
    assert.match(draft.data.id, /^d-[a-z0-9]{10}$/);

    const got = await tools.mail_parse_compose_and_draft.handler(
      { action: 'get_draft', draft_id: draft.data.id },
      { dataDir, sandbox }
    );
    assert.equal(got.data.subject, 'Monthly Close');

    const sent = await tools.mail_imap_smtp_gateway.handler(
      {
        action: 'smtp_send',
        approved: true,
        account: { id: 'corp', address: 'ops@corp.test', user: 'ops@corp.test', smtp_host: '127.0.0.1', smtp_port: mockSmtp.port, smtp_security: 'none' },
        to: ['finance@corp.test'],
        subject: 'Loopback SMTP Verified',
        text: 'Hello over TCP 127.0.0.1',
      },
      { dataDir, sandbox }
    );
    assert.equal(sent.ok, true);
    assert.equal(mockSmtp.state.received.length, 1);
    assert.match(mockSmtp.state.received[0], /X-Mailer: ssp-mail/);

    const folders = await tools.mail_imap_smtp_gateway.handler(
      {
        action: 'imap_list_folders',
        account: { id: 'corp', address: 'ops@corp.test', user: 'ops@corp.test', imap_host: '127.0.0.1', imap_port: mockImap.port, imap_security: 'none' },
      },
      { dataDir, sandbox }
    );
    assert.equal(folders.ok, true);
    assert.ok(folders.result.folders.some((f) => f.path === 'INBOX'));
  });

  await runCase('W2B14_T1_html_xss_and_header_crlf_injection', true, async () => {
    const res = await tools.mail_parse_compose_and_draft.handler(
      {
        action: 'compose_html',
        to: ['user@corp.test'],
        subject: 'Clean Subject',
        markdown_body: 'Hello <script>alert(1)</script><img src=x onerror="evil()"> **safe**',
      },
      { dataDir, sandbox }
    );
    assert.equal(res.ok, true);
    assert.ok(!res.data.html.includes('<script>'), 'XSS script tag must be stripped');
    assert.ok(!res.data.html.includes('onerror'), 'XSS onerror attribute must be stripped');
    assert.match(res.data.html, /<strong>safe<\/strong>/);

    await assert.rejects(
      () =>
        tools.mail_parse_compose_and_draft.handler(
          { action: 'compose_html', to: ['user@corp.test'], subject: 'Inject\r\nBcc: evil@attacker.test', markdown_body: 'hi' },
          { dataDir, sandbox }
        ),
      /line breaks/i
    );
  });

  await runCase('W2B14_T2_draft_id_traversal_and_secret_scrub', true, async () => {
    const d = new Drafts(path.join(dataDir, 'mail', 'drafts'));
    assert.throws(() => d.path('../../etc/passwd'), /invalid draft id/i);
    await assert.rejects(
      () => tools.mail_parse_compose_and_draft.handler({ action: 'get_draft', draft_id: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );

    const badPass = 'SmtpBadSecret_LeakCheck_9911';
    process.env.MAIL_PASSWORD = badPass;
    mockSmtp.state.force535 = true;
    let err535 = null;
    try {
      await tools.mail_imap_smtp_gateway.handler(
        {
          action: 'smtp_send',
          approved: true,
          account: { id: 'corp', address: 'ops@corp.test', user: 'ops@corp.test', smtp_host: '127.0.0.1', smtp_port: mockSmtp.port, smtp_security: 'none' },
          to: ['finance@corp.test'],
          subject: 'Auth Fail',
          text: 'test',
        },
        { dataDir, sandbox }
      );
    } catch (e) {
      err535 = e;
    } finally {
      mockSmtp.state.force535 = false;
      process.env.MAIL_PASSWORD = SMTP_PASS;
    }
    assert.ok(err535);
    assert.ok(!err535.message.includes(badPass), 'SMTP password must be scrubbed on 535 auth failure');
  });

  await runCase('W2B14_T3_unapproved_smtp_send_blocked', true, async () => {
    const before = mockSmtp.state.received.length;
    await assert.rejects(
      () =>
        tools.mail_imap_smtp_gateway.handler(
          {
            action: 'smtp_send',
            approved: false,
            account: { id: 'corp', address: 'ops@corp.test', smtp_host: '127.0.0.1', smtp_port: mockSmtp.port, smtp_security: 'none' },
            to: ['finance@corp.test'],
            subject: 'Blocked',
            text: 'blocked',
          },
          { dataDir, sandbox }
        ),
      (err) => err.code === 'E_APPROVAL_REQUIRED'
    );
    assert.equal(mockSmtp.state.received.length, before);
  });

  await runCase('W2B14_T4_malformed_rfc822_eml_and_sqlite_cache', true, async () => {
    const eml = Buffer.concat([
      Buffer.from('From: sender@corp.test\r\nTo: finance@corp.test\r\nSubject: Invoice Reconciliation Alert\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n'),
      Buffer.from('Reconciliation batch #2026-Q4 completed with 0 discrepancies.\r\n'),
    ]);
    fs.writeFileSync(path.join(dataDir, 'sample.eml'), eml);
    const parsed = await tools.mail_parse_compose_and_draft.handler(
      { action: 'parse_eml', eml_path: 'sample.eml', cache_account: 'corp' },
      { dataDir, sandbox }
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.subject, 'Invoice Reconciliation Alert');

    const hits = await tools.mail_imap_smtp_gateway.handler(
      { action: 'cache_search', account: { id: 'corp' }, query: 'Reconciliation' },
      { dataDir, sandbox }
    );
    assert.equal(hits.ok, true);
    assert.ok(hits.result.count >= 1);
    assert.ok(fs.existsSync(path.join(dataDir, 'mail', 'cache.db')));
  });
} finally {
  mockSmtp.server.close();
  mockImap.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-enterprise-mail-gateway',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
