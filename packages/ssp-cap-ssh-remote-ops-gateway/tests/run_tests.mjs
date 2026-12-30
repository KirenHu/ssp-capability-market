#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';
import { PolicyDeniedError } from '../src/core/lib/policy.js';

const require = createRequire(import.meta.url);
const ssh2 = require('../src/core/vendor/ssh2.cjs');

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-ssh');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

// Generate ephemeral Ed25519 host keypair & client keypair strictly inside --data
function generateEd25519Pem() {
  const kp = ssh2.utils.generateKeyPairSync('ed25519');
  return { privateKey: kp.private, publicKey: kp.public };
}

function startMockSshServer(hostPrivateKeyPem, allowedClientPubKeyBuf) {
  const sftpFiles = new Map();
  let nextHandle = 1;
  const openHandles = new Map();
  const state = { channelsOpened: 0 };

  const server = new ssh2.Server({ hostKeys: [hostPrivateKeyPem] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'publickey') {
        if (ctx.key.data.equals(allowedClientPubKeyBuf)) return ctx.accept();
        return ctx.reject();
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          state.channelsOpened += 1;
          const stream = acceptExec();
          if (info.command.includes('leak_secrets')) {
            stream.write(
              '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----\n' +
              'AWS=AKIAIOSFODNN7EXAMPLE\nGITHUB=ghp_1234567890abcdef1234567890abcdef\nDB_PASSWORD=SuperSecretPass99!\n'
            );
          } else {
            stream.write(`MOCK_EXEC_OK: ${info.command}\n`);
          }
          stream.exit(0);
          stream.end();
        });
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          sftp.on('OPEN', (reqid, filename, flags) => {
            const id = Buffer.from(String(nextHandle++));
            const isWrite = Boolean(flags & ssh2.utils.sftp.OPEN_MODE.WRITE);
            if (!isWrite && !sftpFiles.has(filename)) {
              return sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.NO_SUCH_FILE);
            }
            openHandles.set(id.toString(), { filename, isWrite, chunks: [] });
            sftp.handle(reqid, id);
          });
          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const entry = openHandles.get(handle.toString());
            if (!entry) return sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.FAILURE);
            entry.chunks.push(Buffer.from(data));
            sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.OK);
          });
          sftp.on('READ', (reqid, handle, offset, len) => {
            const entry = openHandles.get(handle.toString());
            const buf = entry ? sftpFiles.get(entry.filename) : null;
            if (!buf || offset >= buf.length) return sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.EOF);
            sftp.data(reqid, buf.subarray(offset, offset + len));
          });
          sftp.on('STAT', (reqid, filename) => {
            const buf = sftpFiles.get(filename);
            if (!buf) return sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.NO_SUCH_FILE);
            sftp.attrs(reqid, { mode: 0o100644, uid: 1000, gid: 1000, size: buf.length, atime: 0, mtime: 0 });
          });
          sftp.on('FSTAT', (reqid, handle) => {
            const entry = openHandles.get(handle.toString());
            const buf = entry ? sftpFiles.get(entry.filename) : null;
            if (!buf) return sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.NO_SUCH_FILE);
            sftp.attrs(reqid, { mode: 0o100644, uid: 1000, gid: 1000, size: buf.length, atime: 0, mtime: 0 });
          });
          sftp.on('CLOSE', (reqid, handle) => {
            const entry = openHandles.get(handle.toString());
            if (entry && entry.isWrite) {
              sftpFiles.set(entry.filename, Buffer.concat(entry.chunks));
            }
            openHandles.delete(handle.toString());
            sftp.status(reqid, ssh2.utils.sftp.STATUS_CODE.OK);
          });
        });
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, state });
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

const hostKey = generateEd25519Pem();
const wrongHostKey = generateEd25519Pem();
const clientKey = generateEd25519Pem();
const parsedHostKey = ssh2.utils.parseKey(hostKey.privateKey);
const parsedWrongKey = ssh2.utils.parseKey(wrongHostKey.privateKey);
const parsedClientKey = ssh2.utils.parseKey(clientKey.privateKey);

const sshDir = path.join(dataDir, 'ssh-state');
fs.mkdirSync(sshDir, { recursive: true });
const clientKeyPath = path.join(sshDir, 'id_ed25519_mock');
fs.writeFileSync(clientKeyPath, clientKey.privateKey, { mode: 0o600 });

const mock = await startMockSshServer(hostKey.privateKey, parsedClientKey.getPublicSSH());

const knownHostsPath = path.join(sshDir, 'known_hosts');
const hostPubB64 = parsedHostKey.getPublicSSH().toString('base64');
const wrongPubB64 = parsedWrongKey.getPublicSSH().toString('base64');
fs.writeFileSync(knownHostsPath, `[127.0.0.1]:${mock.port} ${parsedHostKey.type} ${hostPubB64}\n`, 'utf8');
fs.writeFileSync(
  path.join(sshDir, 'config'),
  `Host mock-srv\n  HostName 127.0.0.1\n  Port ${mock.port}\n  User ops\n  IdentityFile ${clientKeyPath}\n`,
  'utf8'
);

try {
  await runCase('e2e_loopback_ssh2_exec_and_sftp', false, async () => {
    const inv = await tools.ssh_host_inventory_and_policy.handler({ action: 'list_hosts' }, { dataDir, sandbox });
    assert.equal(inv.ok, true);
    assert.equal(inv.data.length, 1);
    assert.equal(inv.data[0].alias, 'mock-srv');

    const ex = await tools.ssh_exec_and_sftp.handler(
      { host_alias: 'mock-srv', action: 'exec', command: 'uname -a' },
      { dataDir, sandbox }
    );
    assert.equal(ex.ok, true);
    assert.match(ex.result.stdout, /MOCK_EXEC_OK: uname -a/);

    fs.writeFileSync(path.join(dataDir, 'deploy.txt'), 'release-v1.0.0-checksum', 'utf8');
    const put = await tools.ssh_exec_and_sftp.handler(
      { host_alias: 'mock-srv', action: 'sftp_put', local_path: 'deploy.txt', remote_path: '/remote/deploy.txt' },
      { dataDir, sandbox }
    );
    assert.equal(put.ok, true);

    const get = await tools.ssh_exec_and_sftp.handler(
      { host_alias: 'mock-srv', action: 'sftp_get', remote_path: '/remote/deploy.txt', local_path: 'fetched/deploy.txt' },
      { dataDir, sandbox }
    );
    assert.equal(get.ok, true);
    assert.equal(fs.readFileSync(path.join(dataDir, 'fetched/deploy.txt'), 'utf8'), 'release-v1.0.0-checksum');
  });

  await runCase('W2B11_T1_policy_blocks_destructive_and_shell_chaining', true, async () => {
    const before = mock.state.channelsOpened;
    for (const badCmd of ['rm -rf /', 'mkfs.ext4 /dev/sda1', 'ls -la && reboot']) {
      await assert.rejects(
        () => tools.ssh_exec_and_sftp.handler({ host_alias: 'mock-srv', action: 'exec', command: badCmd }, { dataDir, sandbox }),
        (err) => err instanceof PolicyDeniedError && err.code === 'POLICY_DENY'
      );
    }
    assert.equal(mock.state.channelsOpened, before, 'Blocked commands must NEVER open an SSH channel');
  });

  await runCase('W2B11_T2_secret_redaction_in_stdout', true, async () => {
    const res = await tools.ssh_exec_and_sftp.handler(
      { host_alias: 'mock-srv', action: 'exec', command: 'echo leak_secrets' },
      { dataDir, sandbox }
    );
    assert.equal(res.ok, true);
    assert.equal(res.redacted, true);
    assert.ok(!res.result.stdout.includes('AKIAIOSFODNN7EXAMPLE'), 'AWS key must be redacted');
    assert.ok(!res.result.stdout.includes('ghp_1234567890abcdef1234567890abcdef'), 'GitHub token must be redacted');
    assert.ok(!res.result.stdout.includes('SuperSecretPass99!'), 'Password must be redacted');
    assert.ok(!res.result.stdout.includes('MIIEvQIBADANBgkqhkiG9w0'), 'Private key must be redacted');
    assert.match(res.result.stdout, /<redacted:private-key>/);
  });

  await runCase('W2B11_T3_sftp_local_path_traversal_blocked', true, async () => {
    await assert.rejects(
      () =>
        tools.ssh_exec_and_sftp.handler(
          { host_alias: 'mock-srv', action: 'sftp_get', remote_path: '/remote/deploy.txt', local_path: '../../etc/passwd' },
          { dataDir, sandbox }
        ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
    await assert.rejects(
      () =>
        tools.ssh_exec_and_sftp.handler(
          { host_alias: 'mock-srv', action: 'sftp_put', local_path: '~/.ssh/id_rsa', remote_path: '/tmp/stolen' },
          { dataDir, sandbox }
        ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  await runCase('W2B11_T4_host_key_mismatch_rejected', true, async () => {
    fs.writeFileSync(knownHostsPath, `[127.0.0.1]:${mock.port} ${parsedWrongKey.type} ${wrongPubB64}\n`, 'utf8');
    try {
      await assert.rejects(
        () => tools.ssh_exec_and_sftp.handler({ host_alias: 'mock-srv', action: 'exec', command: 'echo hi' }, { dataDir, sandbox }),
        (err) => err.code === 'E_HOST_KEY_MISMATCH' || /host key/i.test(err.message)
      );
    } finally {
      fs.writeFileSync(knownHostsPath, `[127.0.0.1]:${mock.port} ${parsedHostKey.type} ${hostPubB64}\n`, 'utf8');
    }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const report = {
  service_id: 'ssp-cap-ssh-remote-ops-gateway',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
