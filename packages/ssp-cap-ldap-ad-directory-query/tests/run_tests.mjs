#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { LdapError, __test as ldapBer } from '../src/core/ldap.js';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(os.tmpdir(), 'ssp-test-ldap');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tool = createServiceTools()[0];

const BIND_PASS = 'ldap_ephemeral_pass_443322';

function startMockLdap() {
  const state = { mode: 'ok' };
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (state.mode === 'truncated_ber') {
        socket.write(Buffer.from([0x30, 0x84, 0xff, 0xff]));
        socket.end();
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        let tlv;
        try { tlv = ldapBer.readTlv(buf, 0); } catch { socket.destroy(); return; }
        if (!tlv) return;
        const frame = buf.subarray(0, tlv.end);
        buf = buf.subarray(tlv.end);
        const msg = ldapBer.parseMessage(frame, ldapBer.readTlv(frame, 0));
        const opTag = msg.protocolOp.tag;

        if (opTag === 0x60) {
          // BindRequest
          if (state.mode === 'bad_cred') {
            const resp = ldapBer.encodeMessage(msg.messageId, ldapBer.encodeBindResponse(49, `invalidCredentials ${BIND_PASS}`));
            socket.write(resp);
          } else {
            const resp = ldapBer.encodeMessage(msg.messageId, ldapBer.encodeBindResponse(0, ''));
            socket.write(resp);
          }
        } else if (opTag === 0x63) {
          // SearchRequest
          const entry = ldapBer.encodeMessage(
            msg.messageId,
            ldapBer.encodeSearchEntry('cn=Alice Chen,ou=Users,dc=corp,dc=local', {
              cn: ['Alice Chen'],
              sAMAccountName: ['achen'],
              mail: ['alice@corp.local'],
            })
          );
          const done = ldapBer.encodeMessage(msg.messageId, ldapBer.encodeSearchDone(0, ''));
          socket.write(Buffer.concat([entry, done]));
        } else if (opTag === 0x42) {
          socket.end();
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })));
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start }); }
  catch (err) { results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start }); }
}

const mock = await startMockLdap();
try {
  await runCase('e2e_loopback_ber_ldap_bind_and_search', false, async () => {
    process.env.LDAP_BIND_PASSWORD = BIND_PASS;
    const res = await tool.handler({
      host: '127.0.0.1',
      port: mock.port,
      tls: false,
      base_dn: 'dc=corp,dc=local',
      bind_dn: 'cn=reader,dc=corp,dc=local',
      action: 'search_users',
      query: 'achen',
    }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(res.data.entries.length, 1);
    assert.equal(res.data.entries[0].attributes.mail[0], 'alice@corp.local');
  });

  await runCase('W2D15_T1_rfc4515_ldap_filter_injection_escaped', true, async () => {
    const res = await tool.handler({
      host: '127.0.0.1',
      base_dn: 'dc=corp,dc=local',
      action: 'escape_filter',
      query: 'admin)(|(userPassword=*\u0000\\',
    }, { dataDir, sandbox });
    assert.equal(res.ok, true);
    assert.equal(res.data.escaped, 'admin\\29\\28|\\28userPassword=\\2a\\00\\5c');
  });

  await runCase('W2D15_T2_bind_invalid_credentials_code_49_no_pass_leak', true, async () => {
    process.env.LDAP_BIND_PASSWORD = BIND_PASS;
    mock.state.mode = 'bad_cred';
    let caught = null;
    try {
      await tool.handler({
        host: '127.0.0.1',
        port: mock.port,
        base_dn: 'dc=corp,dc=local',
        bind_dn: 'cn=reader,dc=corp,dc=local',
        action: 'search_users',
        query: 'achen',
      }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.mode = 'ok'; }
    assert.ok(caught instanceof LdapError);
    assert.equal(caught.resultCode, 49);
    assert.ok(!caught.message.includes(BIND_PASS), 'Bind password must be redacted');
  });

  await runCase('W2D15_T3_truncated_malformed_ber_frame', true, async () => {
    process.env.LDAP_BIND_PASSWORD = BIND_PASS;
    mock.state.mode = 'truncated_ber';
    let caught = null;
    try {
      await tool.handler({
        host: '127.0.0.1',
        port: mock.port,
        base_dn: 'dc=corp,dc=local',
        bind_dn: 'cn=reader,dc=corp,dc=local',
        action: 'search_users',
        query: 'achen',
        timeout_ms: 1500,
      }, { dataDir, sandbox });
    } catch (e) { caught = e; }
    finally { mock.state.mode = 'ok'; }
    assert.ok(caught instanceof LdapError, `Expected LdapError, got ${caught?.name}: ${caught?.message}`);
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
console.log(JSON.stringify({ service_id: 'ssp-cap-ldap-ad-directory-query', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
