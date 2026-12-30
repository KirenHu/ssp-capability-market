#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { inspectProxyEnv } from '../src/core/lib/transport.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-slack');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const GOOD_TOKEN = 'xoxb-0000000000-ephemeral-mock-token-2026';

function startMockSlack() {
  const state = { forceError: null, postedPayloads: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      if (raw) {
        const ct = String(req.headers['content-type'] || '');
        if (ct.includes('application/json')) {
          try { body = JSON.parse(raw); } catch {}
        } else {
          body = Object.fromEntries(new URLSearchParams(raw).entries());
        }
      }

      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${GOOD_TOKEN}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'invalid_auth' }));
      }
      if (state.forceError) {
        const errObj = state.forceError;
        state.forceError = null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, ...errObj }));
      }

      if (req.url === '/api/auth.test') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, team: 'SSP Mock Workspace', team_id: 'T001', user: 'ssp-bot', user_id: 'U001', bot_id: 'B001' }));
      }
      if (req.url === '/api/conversations.list' || req.url === '/api/users.conversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, channels: [{ id: 'C01234567', name: 'ops-alerts', is_private: false, is_member: true }] }));
      }
      if (req.url === '/api/conversations.history') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, messages: [{ ts: '1700000000.000100', text: 'Deployment verified OK' }], has_more: false }));
      }
      if (req.url === '/api/conversations.replies') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, messages: [{ ts: '1700000000.000100', text: 'Root' }, { ts: '1700000001.000200', text: 'Ack' }], has_more: false }));
      }
      if (req.url === '/api/chat.postMessage') {
        state.postedPayloads.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, channel: body.channel || 'C01234567', ts: '1700000002.000300' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unknown_method' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, apiUrl: `http://127.0.0.1:${port}/api/`, state });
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

const mock = await startMockSlack();
try {
  process.env.SLACK_API_URL = mock.apiUrl;
  process.env.SLACK_BOT_TOKEN = GOOD_TOKEN;

  await runCase('e2e_loopback_slack_health_channels_history_post', false, async () => {
    const h = await tool.handler({ action: 'health' }, { dataDir, sandbox });
    assert.equal(h.ok, true);
    assert.equal(h.data.team, 'SSP Mock Workspace');

    const chs = await tool.handler({ action: 'list_channels' }, { dataDir, sandbox });
    assert.equal(chs.data[0].id, 'C01234567');

    const hist = await tool.handler({ action: 'history', channel: 'C01234567' }, { dataDir, sandbox });
    assert.equal(hist.data.messages[0].text, 'Deployment verified OK');

    const posted = await tool.handler(
      { action: 'post_message', channel: 'C01234567', text: 'Release v1.0 green', approved: true },
      { dataDir, sandbox }
    );
    assert.equal(posted.ok, true);
    assert.equal(posted.data.ts, '1700000002.000300');
  });

  await runCase('W2B17_T1_slack_invalid_auth_and_missing_scope', true, async () => {
    const badTok = 'xoxb-9999999999-bad-secret-leak-check';
    process.env.SLACK_BOT_TOKEN = badTok;
    let errAuth = null;
    try {
      await tool.handler({ action: 'health' }, { dataDir, sandbox });
    } catch (e) {
      errAuth = e;
    } finally {
      process.env.SLACK_BOT_TOKEN = GOOD_TOKEN;
    }
    assert.ok(errAuth);
    assert.match(errAuth.message, /invalid_auth|认证失败/);
    assert.ok(!errAuth.message.includes(badTok), 'xoxb token must never leak in error output');

    mock.state.forceError = { error: 'missing_scope', needed: 'channels:history', provided: 'chat:write' };
    await assert.rejects(
      () => tool.handler({ action: 'history', channel: 'C01234567' }, { dataDir, sandbox }),
      /missing_scope|channels:history/
    );
  });

  await runCase('W2B17_T2_invalid_api_url_and_proxy_env_safety', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'health', slack_api_url: 'ftp://evil.example.com/api/' }, { dataDir, sandbox }),
      (err) => err.code === 'E_INVALID_API_URL'
    );
    const badProxy = inspectProxyEnv({ HTTP_PROXY: 'socks5://invalid-proxy', HTTPS_PROXY: 'not-a-url' });
    assert.equal(badProxy.configured, true);
    assert.equal(badProxy.valid, false);
    assert.equal(badProxy.invalidEntries.length, 2);
  });

  await runCase('W2B17_T3_long_markdown_fallback_truncation_and_unapproved_post', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'post_message', channel: 'C01234567', text: 'Should block', approved: false }, { dataDir, sandbox }),
      (err) => err.code === 'E_APPROVAL_REQUIRED'
    );

    const beforeCount = mock.state.postedPayloads.length;
    const longText = 'A'.repeat(12500);
    const posted = await tool.handler(
      { action: 'post_message', channel: 'C01234567', text: longText, approved: true },
      { dataDir, sandbox }
    );
    assert.equal(posted.ok, true);
    const lastPayload = mock.state.postedPayloads[beforeCount];
    assert.ok(lastPayload, 'Expected payload sent to mock server');
    assert.equal(lastPayload.blocks, undefined, 'Messages >12,000 chars must fall back from markdown block to plain text');
  });

  await runCase('W2B17_T4_invalid_channel_id_and_ts_validation', true, async () => {
    await assert.rejects(
      () => tool.handler({ action: 'history', channel: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () => tool.handler({ action: 'thread', channel: 'C01234567', thread_ts: 'not-a-ts' }, { dataDir, sandbox }),
      /thread_ts|时间戳/i
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-slack-workspace-messaging-service',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
