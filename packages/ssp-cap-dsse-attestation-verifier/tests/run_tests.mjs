#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const stable = (v) => JSON.stringify(v, (_, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

function signDsse(statement, keyId, privateKey) {
  const payloadType = 'application/vnd.in-toto+json';
  const payload = Buffer.from(JSON.stringify(statement));
  const pae = Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `), payload]);
  const sig = crypto.sign(null, pae, privateKey).toString('base64');
  return { payloadType, payload: payload.toString('base64'), signatures: [{ keyid: keyId, sig }] };
}

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-dsse-test-'));
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const results = [];
  let dirtyCount = 0;
  async function runCase(name, dirty, fn) {
    if (dirty) dirtyCount += 1;
    try { await fn(); results.push({ name, dirty, passed: true }); }
    catch (err) { results.push({ name, dirty, passed: false, error: err?.message || String(err) }); }
  }

  const kp1 = crypto.generateKeyPairSync('ed25519');
  const kp2 = crypto.generateKeyPairSync('ed25519');
  const pem1 = kp1.publicKey.export({ type: 'spki', format: 'pem' });
  const pem2 = kp2.publicKey.export({ type: 'spki', format: 'pem' });
  const targetBytes = Buffer.from('release-artifact-v1.0.0');
  const targetSha = sha(targetBytes);
  const wrongSha = sha(Buffer.from('unrelated-artifact'));

  await runCase('W2C_S44_T1_quorum_bypass_unrelated_subject_blocked', true, async () => {
    const envWrongSubj = signDsse({
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'pkg.tar.gz', digest: { sha256: wrongSha } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: { buildType: 'offline' },
    }, 'K1', kp1.privateKey);
    const envGoodSubj = signDsse({
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'pkg.tar.gz', digest: { sha256: targetSha } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: { buildType: 'offline' },
    }, 'K2', kp2.privateKey);

    const manifest = {
      schemaVersion: 1,
      subject: { id: 'pkg.tar.gz', path: 'pkg.tar.gz', sha256: targetSha },
      trust: {
        threshold: 2,
        keys: [
          { id: 'K1', algorithm: 'ed25519', publicKeyPath: 'k1.pem', sha256: sha(Buffer.from(pem1)) },
          { id: 'K2', algorithm: 'ed25519', publicKeyPath: 'k2.pem', sha256: sha(Buffer.from(pem2)) },
        ],
      },
      attestations: [
        { id: 'a1', path: 'a1.json', sha256: sha(Buffer.from(stable(envWrongSubj))) },
        { id: 'a2', path: 'a2.json', sha256: sha(Buffer.from(stable(envGoodSubj))) },
      ],
      policy: { minVerifiedAttestations: 1 },
    };
    const res = await call('verify_dsse_attestation_inline', {
      manifest,
      artifact_sha256: targetSha,
      keys: [{ id: 'K1', pem: pem1 }, { id: 'K2', pem: pem2 }],
      envelopes: [{ id: 'a1', envelope: envWrongSubj }, { id: 'a2', envelope: envGoodSubj }],
      policy: manifest.policy,
    });
    assert.equal(res.verified, false, '2-of-2 quorum must NOT be satisfied by K1 signing unrelated subject');
    assert.deepEqual(res.verified_signers, ['K2'], 'only K2 should be credited as verified signer');
  });

  await runCase('W2C_S44_T2_missing_json_pointer_claim_no_crash', true, async () => {
    const env = signDsse({
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'pkg.tar.gz', digest: { sha256: targetSha } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: { buildType: 'offline' },
    }, 'K1', kp1.privateKey);
    const manifest = {
      schemaVersion: 1,
      subject: { id: 'pkg.tar.gz', path: 'pkg.tar.gz', sha256: targetSha },
      trust: { threshold: 1, keys: [{ id: 'K1', algorithm: 'ed25519', publicKeyPath: 'k1.pem', sha256: sha(Buffer.from(pem1)) }] },
      attestations: [{ id: 'a1', path: 'a1.json', sha256: sha(Buffer.from(stable(env))) }],
      policy: { requiredClaims: [{ pointer: '/predicate/nonexistent/field', sha256: sha('expected') }] },
    };
    const res = await call('verify_dsse_attestation_inline', {
      manifest,
      artifact_sha256: targetSha,
      keys: [{ id: 'K1', pem: pem1 }],
      envelopes: [{ id: 'a1', envelope: env }],
      policy: manifest.policy,
    });
    assert.equal(res.verified, false);
    assert.equal(res.attestations[0].claims[0].matched, false);
    assert.equal(res.attestations[0].claims[0].reason, 'pointer_not_found');
  });

  await runCase('W2C_S44_T3_inline_envelope_sha256_pinning_mismatch', true, async () => {
    const env = signDsse({
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'pkg.tar.gz', digest: { sha256: targetSha } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: { buildType: 'offline' },
    }, 'K1', kp1.privateKey);
    const manifest = {
      schemaVersion: 1,
      subject: { id: 'pkg.tar.gz', path: 'pkg.tar.gz', sha256: targetSha },
      trust: { threshold: 1, keys: [{ id: 'K1', algorithm: 'ed25519', publicKeyPath: 'k1.pem', sha256: sha(Buffer.from(pem1)) }] },
      attestations: [{ id: 'a1', path: 'a1.json', sha256: '0'.repeat(64) }],
      policy: { minVerifiedAttestations: 1 },
    };
    const res = await call('verify_dsse_attestation_inline', {
      manifest,
      artifact_sha256: targetSha,
      keys: [{ id: 'K1', pem: pem1 }],
      envelopes: [{ id: 'a1', envelope: env }],
      policy: manifest.policy,
    });
    assert.equal(res.verified, false);
    assert.equal(res.attestations[0].envelopeDigestMatch, false);
  });

  await runCase('W2C_S44_T4_symlink_artifact_dir_escape_blocked', true, async () => {
    const env = signDsse({
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'pkg.tar.gz', digest: { sha256: targetSha } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: { buildType: 'offline' },
    }, 'K1', kp1.privateKey);
    fs.writeFileSync(path.join(sandbox.root, 'pkg.tar.gz'), targetBytes);
    fs.writeFileSync(path.join(sandbox.root, 'k1.pem'), pem1);
    const envStr = stable(env);
    fs.writeFileSync(path.join(sandbox.root, 'a1.json'), envStr);
    const manifest = {
      schemaVersion: 1,
      subject: { id: 'pkg.tar.gz', path: 'pkg.tar.gz', sha256: targetSha },
      trust: { threshold: 1, keys: [{ id: 'K1', algorithm: 'ed25519', publicKeyPath: 'k1.pem', sha256: sha(Buffer.from(pem1)) }] },
      attestations: [{ id: 'a1', path: 'a1.json', sha256: sha(Buffer.from(envStr)) }],
      policy: { minVerifiedAttestations: 1 },
    };
    fs.writeFileSync(path.join(sandbox.root, 'att_manifest.json'), JSON.stringify(manifest));

    const outsideDir = '/tmp/ssp_outside_dsse_' + process.pid;
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(sandbox.root, 'evil_receipts'));

    await assert.rejects(
      () => call('verify_dsse_attestation_bundle', { manifest_path: 'att_manifest.json', policy: {}, artifact_out_dir: 'evil_receipts' }),
      (e) => (e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION') || e.code === 'PATH_ESCAPE'
    );
    assert.equal(fs.readdirSync(outsideDir).length, 0, 'outside symlink dir must remain untouched');
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-dsse-attestation-verifier', passed, failed, dirty_data_cases: dirtyCount, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main();
