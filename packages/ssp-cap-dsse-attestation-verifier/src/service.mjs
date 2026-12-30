import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAttestationProof, verifyAttestationInline } from './core/lib/attestation-proof.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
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
    mk('verify_dsse_attestation_bundle', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const mAbs = sandbox.resolve(input.manifest_path || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(mAbs);
      if (fs.statSync(mAbs).isDirectory()) {
        return { ok: true, empty: true, verdict: 'no_manifest', message: 'No attestation manifest JSON in directory.' };
      }
      const artDirRel = input.artifact_out_dir || 'receipts';
      const artAbs = sandbox.resolve(artDirRel, { mustExist: false, allowRoot: false });
      if (fs.existsSync(artAbs)) sandbox.assertNoSymlinkEscape(artAbs);
      const res = await verifyAttestationProof({
        workspaceRoot: dataDir,
        manifestPath: sandbox.toRelative(mAbs),
        artifactDir: sandbox.toRelative(artAbs),
      });
      return { ok: true, ...res };
    }),

    mk('verify_dsse_attestation_inline', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const manifestObj = { ...(input.manifest || {}) };
      if (input.policy && !manifestObj.policy) manifestObj.policy = input.policy;
      const res = await verifyAttestationInline({
        manifestJson: manifestObj,
        subjectBase64: input.subject_base64,
        subjectSha256: input.artifact_sha256,
        keysJson: input.keys || input.policy?.keys || [],
        envelopesJson: input.envelopes || [],
      });
      return { ok: true, ...res };
    }),
  ];
}
