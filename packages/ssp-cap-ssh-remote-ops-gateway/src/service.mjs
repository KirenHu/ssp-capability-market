import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { buildHostTable, normalizeConfig } from './core/lib/config.js';
import { checkHostKey } from './core/lib/knownhosts.js';
import { assertCommandAllowed, createPolicy, PolicyDeniedError } from './core/lib/policy.js';
import { redactSecrets } from './core/lib/redact.js';
import { openSftp } from './core/lib/sftp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ssh2 = require('./core/vendor/ssh2.cjs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function rejectHomePath(p) {
  if (typeof p === 'string' && (p === '~' || p.startsWith('~/') || p.startsWith('~\\'))) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Host homedir path is forbidden in tenant sandbox: ${p}`);
  }
}

function resolveTenantSsh(dataDir, sandbox) {
  const sshDir = path.join(dataDir, 'ssh-state');
  const sshConfigPath = path.join(sshDir, 'config');
  const knownHostsPath = path.join(sshDir, 'known_hosts');
  const cfg = normalizeConfig({
    useSshConfig: fs.existsSync(sshConfigPath),
    sshConfigPath,
    knownHostsPath,
    statePath: path.join(sshDir, 'state.json'),
    hostKeyPolicy: 'strict',
  });
  const table = buildHostTable(cfg);
  // Validate every identityFile strictly stays inside --data
  for (const [, spec] of table.hosts) {
    if (spec.identityFile) {
      rejectHomePath(spec.identityFile);
      const rel = path.isAbsolute(spec.identityFile) ? path.relative(sandbox.root, spec.identityFile) : spec.identityFile;
      spec.identityFile = sandbox.resolve(rel, { mustExist: false, allowRoot: false });
    }
  }
  return { cfg, table, sshDir, knownHostsPath };
}

function connectSsh2(spec, knownHostsPath, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    let hostKeyError = null;
    const timer = setTimeout(() => {
      try { client.end(); } catch {}
      reject(new Error(`SSH connect timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    client.on('ready', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(hostKeyError || err);
    });

    const connectOpts = {
      host: spec.host,
      port: spec.port,
      username: spec.user,
      readyTimeout: timeoutMs,
      hostVerifier: (blob) => {
        const res = checkHostKey({ blob, host: spec.host, port: spec.port, knownHostsPath });
        if (res.status === 'match') return true;
        hostKeyError = new Error(`SSH host key verification failed (${res.status}) for ${spec.host}:${spec.port}`);
        hostKeyError.code = res.status === 'mismatch' ? 'E_HOST_KEY_MISMATCH' : 'E_HOST_KEY_UNKNOWN';
        return false;
      },
    };
    if (spec.identityFile && fs.existsSync(spec.identityFile)) {
      connectOpts.privateKey = fs.readFileSync(spec.identityFile);
    }
    client.connect(connectOpts);
  });
}

function execRemote(client, command, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`SSH exec timed out after ${timeoutMs}ms`)), timeoutMs);
    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        return reject(err);
      }
      let stdout = '';
      let stderr = '';
      stream.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      stream.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      stream.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exit_code: code ?? 0, stdout, stderr });
      });
    });
  });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));
  const policy = createPolicy();

  return [
    {
      name: 'ssh_host_inventory_and_policy',
      description: map.ssh_host_inventory_and_policy.description,
      inputSchema: map.ssh_host_inventory_and_policy.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        process.env.SSP_DATA_DIR = dataDir;
        if (typeof input.path === 'string' && input.path.length > 0) {
          rejectHomePath(input.path);
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action || 'list_hosts';
        const { table, knownHostsPath } = resolveTenantSsh(dataDir, sandbox);

        if (action === 'list_hosts') {
          const hosts = [...table.hosts.values()].map((h) => ({
            alias: h.alias,
            host: h.host,
            port: h.port,
            user: h.user,
            has_identity_file: Boolean(h.identityFile && fs.existsSync(h.identityFile)),
          }));
          return { ok: true, action, data: hosts };
        }

        if (action === 'classify_command') {
          const cmd = String(input.command || '');
          const verdict = policy.evaluate({ alias: input.host_alias || 'default', host: input.host_alias || 'default', command: cmd });
          return { ok: true, action, data: verdict };
        }

        if (action === 'test_host') {
          const spec = table.hosts.get(String(input.host_alias || ''));
          if (!spec) throw new Error(`Unknown SSH host alias: ${input.host_alias}`);
          const client = await connectSsh2(spec, knownHostsPath, 10000);
          client.end();
          return { ok: true, action, data: { alias: spec.alias, reachable: true, host: spec.host, port: spec.port } };
        }

        throw new Error(`Unsupported SSH inventory action: ${action}`);
      },
    },
    {
      name: 'ssh_exec_and_sftp',
      description: map.ssh_exec_and_sftp.description,
      inputSchema: map.ssh_exec_and_sftp.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        process.env.SSP_DATA_DIR = dataDir;
        if (typeof input.path === 'string' && input.path.length > 0) {
          rejectHomePath(input.path);
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.remote_path === 'string' && /(^|[\/])\.\.([\/]|$)/.test(input.remote_path)) {
          throw new SandboxError('E_SANDBOX_VIOLATION', `Path traversal in remote_path is forbidden: ${input.remote_path}`);
        }
        if (typeof input.local_path === 'string' && input.local_path.length > 0) {
          rejectHomePath(input.local_path);
          sandbox.resolve(input.local_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          const { table } = resolveTenantSsh(dataDir, sandbox);
          return { ok: true, action: 'status', redacted: false, result: { host_count: table.hosts.size, sandbox_ready: true } };
        }

        const { table, knownHostsPath } = resolveTenantSsh(dataDir, sandbox);
        const spec = table.hosts.get(String(input.host_alias || ''));
        if (!spec) throw new Error(`Unknown SSH host alias: ${input.host_alias}`);
        const timeoutMs = Math.min(Math.max(Number(input.timeout_ms) || 30000, 1000), 300000);

        if (action === 'exec') {
          const command = String(input.command || '').trim();
          if (!command) throw new Error('command is required for exec');
          // Policy check BEFORE opening SSH transport/channel!
          assertCommandAllowed(policy, { host: spec.alias, command });
          const client = await connectSsh2(spec, knownHostsPath, timeoutMs);
          try {
            const raw = await execRemote(client, command, timeoutMs);
            const rOut = redactSecrets(raw.stdout);
            const rErr = redactSecrets(raw.stderr);
            const pi = sanitizeUntrustedText(rOut.text).flags;
            return {
              ok: raw.exit_code === 0,
              action,
              redacted: rOut.hits.length > 0 || rErr.hits.length > 0,
              result: {
                exit_code: raw.exit_code,
                stdout: rOut.text,
                stderr: rErr.text,
                redaction_hits: [...rOut.hits, ...rErr.hits],
                ...(pi.length > 0 ? { security_warnings: pi } : {}),
              },
            };
          } finally {
            client.end();
          }
        }

        if (action === 'sftp_put' || action === 'sftp_get') {
          if (!input.local_path) throw new Error('local_path is required for SFTP');
          if (!input.remote_path) throw new Error('remote_path is required for SFTP');
          const absLocal = sandbox.resolve(input.local_path, { mustExist: action === 'sftp_put', allowRoot: false });
          const client = await connectSsh2(spec, knownHostsPath, timeoutMs);
          try {
            const sftp = await openSftp(client, { timeoutMs });
            if (action === 'sftp_put') {
              await new Promise((resolve, reject) => sftp.fastPut(absLocal, String(input.remote_path), (e) => (e ? reject(e) : resolve())));
              return { ok: true, action, redacted: false, result: { local_path: path.relative(sandbox.root, absLocal), remote_path: input.remote_path, bytes: fs.statSync(absLocal).size } };
            } else {
              fs.mkdirSync(path.dirname(absLocal), { recursive: true });
              await new Promise((resolve, reject) => sftp.fastGet(String(input.remote_path), absLocal, (e) => (e ? reject(e) : resolve())));
              return { ok: true, action, redacted: false, result: { local_path: path.relative(sandbox.root, absLocal), remote_path: input.remote_path, bytes: fs.statSync(absLocal).size } };
            }
          } finally {
            client.end();
          }
        }

        throw new Error(`Unsupported ssh_exec_and_sftp action: ${action}`);
      },
    },
  ];
}
