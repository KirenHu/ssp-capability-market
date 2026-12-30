#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, PKG_ROOT } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-pqc-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox, pythonBin: opts.python });
  const pyExe = opts.python || process.env.SSP_PYTHON || 'python3';
  const pyEnv = { ...process.env, PYTHONPATH: path.join(PKG_ROOT, 'src/core'), PYTHONDONTWRITEBYTECODE: '1' };

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  await runCase('E2E_mlkem1024_and_sm2_roundtrip', false, async () => {
    for (const [algo, suite] of [['mlkem1024', 'EN-PQ-1024'], ['sm2', 'ZH']]) {
      const kp = await call('pqc_gm_keygen', { algorithm: algo });
      assert.equal(kp.ok, true);
      const pt = Buffer.from('hello-pqc-gm-' + suite).toString('base64');
      const enc = await call('pqc_gm_encrypt_envelope', { suite, plaintext_b64: pt, recipient_public_key_b64: kp.public_key_b64, psk: 'tenant-secret' });
      assert.equal(enc.ok, true);
      const dec = await call('pqc_gm_decrypt_envelope', { envelope_b64: enc.envelope_b64, recipient_private_key_b64: kp.private_key_b64, psk: 'tenant-secret' });
      assert.equal(dec.plaintext_b64, pt);
    }
  });

  await runCase('W2C_S47_T1_tampered_ciphertext_c3_and_aead_rejected', true, async () => {
    // 1) AEAD bit-flip rejected
    const kp = await call('pqc_gm_keygen', { algorithm: 'mlkem768' });
    const enc = await call('pqc_gm_encrypt_envelope', { suite: 'EN-PQ', plaintext_b64: Buffer.from('secret-data').toString('base64'), recipient_public_key_b64: kp.public_key_b64 });
    const envObj = JSON.parse(Buffer.from(enc.envelope_b64, 'base64').toString('utf8'));
    const ctBuf = Buffer.from(envObj.ciphertext_b64, 'base64');
    ctBuf[0] ^= 0x01;
    envObj.ciphertext_b64 = ctBuf.toString('base64');
    const tamperedB64 = Buffer.from(JSON.stringify(envObj)).toString('base64');
    await assert.rejects(() => call('pqc_gm_decrypt_envelope', { envelope_b64: tamperedB64, recipient_private_key_b64: kp.private_key_b64 }));

    // 2) SM2 C3 single-bit flip rejected with constant-time compare_digest
    const out = execFileSync(pyExe, ['-B', '-c', `
from sip_protocol.crypto.sm2 import SM2PrivateKey
from sip_protocol.crypto.sm3 import sm3_hash
from sip_protocol.crypto.sm2_ciphertext import sm2_decrypt, _kdf, C1_LEN, Sm2DecryptError
priv = SM2PrivateKey.generate()
pub = priv.public_key()
eph = SM2PrivateKey.generate()
c1 = eph.public_key().point
msg = b"gm-payload"
shared = eph.exchange_point(pub)
ks = _kdf(shared, len(msg))
c2 = bytes(a ^ b for a, b in zip(msg, ks))
half = C1_LEN // 2
c3 = sm3_hash(shared[:half] + msg + shared[half:])
assert sm2_decrypt(int.from_bytes(priv.private_bytes(), "big"), c1, c2, c3) == msg
bad_c3 = bytes([c3[0] ^ 1]) + c3[1:]
try:
    sm2_decrypt(int.from_bytes(priv.private_bytes(), "big"), c1, c2, bad_c3)
    raise SystemExit(1)
except Sm2DecryptError:
    print("C3_REJECTED_OK")
`], { env: pyEnv, encoding: 'utf8' }).trim();
    assert.equal(out, 'C3_REJECTED_OK');
  });

  await runCase('W2C_S47_T2_argon2_random_salt_no_fixed_salt', true, async () => {
    const out = execFileSync(pyExe, ['-B', '-c', `
from sip_protocol.crypto.argon2 import hash_psk
h1, s1 = hash_psk(b"secret-psk", salt=None)
h2, s2 = hash_psk(b"secret-psk", salt=None)
assert len(s1) == 16 and len(s2) == 16
assert s1 != s2
assert s1 != b"SIPProtocolTestSalt" and s2 != b"SIPProtocolTestSalt"
print("RANDOM_SALT_OK")
`], { env: pyEnv, encoding: 'utf8' }).trim();
    assert.equal(out, 'RANDOM_SALT_OK');
  });

  await runCase('W2C_S47_T3_unpacker_output_path_traversal_blocked', true, async () => {
    const kp = await call('pqc_gm_keygen', { algorithm: 'mlkem768' });
    const enc = await call('pqc_gm_encrypt_envelope', { suite: 'EN-PQ', plaintext_b64: Buffer.from('test').toString('base64'), recipient_public_key_b64: kp.public_key_b64 });
    const outside = '/tmp/ssp_pwn_crypto_' + process.pid + '.bin';
    fs.rmSync(outside, { force: true });
    await assert.rejects(
      () => call('pqc_gm_decrypt_envelope', { envelope_b64: enc.envelope_b64, recipient_private_key_b64: kp.private_key_b64, out_path: '../../tmp/pwn_crypto.bin' }),
      (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION'
    );
    // Also verify unpack_file(base_dir=...) directly blocks escape
    const out = execFileSync(pyExe, ['-B', '-c', `
import os, sys
from sip_protocol.filetransfer.packer import pack_file
from sip_protocol.filetransfer.unpacker import unpack_file
base = sys.argv[1]
src = os.path.join(base, "in.txt")
open(src, "wb").write(b"hello filetransfer")
key = os.urandom(32)
pr = pack_file(src, key, os.path.join(base, "in.sipft"))
try:
    unpack_file(pr.artifact_path, key, output_path="/tmp/ssp_escape_ft.bin", base_dir=base)
    raise SystemExit(1)
except ValueError as e:
    assert "E_SANDBOX_VIOLATION" in str(e)
    print("UNPACK_GUARD_OK")
`, sandbox.root], { env: pyEnv, encoding: 'utf8' }).trim();
    assert.equal(out, 'UNPACK_GUARD_OK');
    assert.equal(fs.existsSync('/tmp/ssp_escape_ft.bin'), false);
  });

  await runCase('W2C_S47_T4_truncated_envelope_and_wrong_key_length', true, async () => {
    const kp = await call('pqc_gm_keygen', { algorithm: 'mlkem768' });
    await assert.rejects(
      () => call('pqc_gm_decrypt_envelope', { envelope_b64: Buffer.from('0123456789').toString('base64'), recipient_private_key_b64: kp.private_key_b64 }),
      /Malformed|truncated|E_CRYPTO_ERROR/
    );
    await assert.rejects(
      () => call('pqc_gm_encrypt_envelope', { suite: 'EN-PQ', plaintext_b64: Buffer.from('hi').toString('base64'), recipient_public_key_b64: 'not-a-key!' }),
      /E_CRYPTO_ERROR|base64|binascii|Incorrect|Non-base64/i
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-pqc-gm-e2e-crypto', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
