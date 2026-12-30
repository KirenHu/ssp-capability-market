import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const CORE_DIR = path.join(__dirname, 'core');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      if (v.trim().startsWith('~')) throw new SandboxError('E_SANDBOX_VIOLATION', `Tilde path forbidden: ${v}`);
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function runCrypto(payload, pythonBin) {
  const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
  const res = spawnSync(exe, ['-B', path.join(CORE_DIR, 'crypto_cli.py')], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: CORE_DIR, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
    maxBuffer: 20 * 1024 * 1024,
  });
  let parsed = null;
  try { parsed = JSON.parse((res.stdout || '').trim()); } catch {}
  if (!parsed) {
    throw new Error(`Crypto engine failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(0, 500)}`);
  }
  if (!parsed.ok) {
    const err = new Error(parsed.error || 'Crypto operation failed');
    err.code = parsed.code || 'E_CRYPTO_ERROR';
    throw err;
  }
  return parsed;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('pqc_gm_keygen', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const res = runCrypto({ action: 'keygen', algorithm: input.algorithm || 'mlkem768' }, pythonBin);
      if (typeof input.out_key_path === 'string' && input.out_key_path.trim() && input.out_key_path.trim() !== '.') {
        const outAbs = sandbox.resolve(input.out_key_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, JSON.stringify({ algorithm: res.algorithm, public_key_b64: res.public_key_b64, private_key_b64: res.private_key_b64 }, null, 2), 'utf8');
        res.out_key_path = sandbox.toRelative(outAbs);
      }
      return res;
    }),

    mk('pqc_gm_encrypt_envelope', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const payload = { action: 'encrypt', base_dir: dataDir, ...input };
      if (input.input_path) payload.input_path = sandbox.resolve(input.input_path, { mustExist: true, allowRoot: false });
      if (input.out_envelope_path) payload.out_envelope_path = sandbox.resolve(input.out_envelope_path, { mustExist: false, allowRoot: false });
      return runCrypto(payload, pythonBin);
    }),

    mk('pqc_gm_decrypt_envelope', async (args, { dataDir, sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const payload = { action: 'decrypt', base_dir: dataDir, ...input };
      if (input.envelope_path) payload.envelope_path = sandbox.resolve(input.envelope_path, { mustExist: true, allowRoot: false });
      if (input.out_path) payload.out_path = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
      return runCrypto(payload, pythonBin);
    }),
  ];
}
