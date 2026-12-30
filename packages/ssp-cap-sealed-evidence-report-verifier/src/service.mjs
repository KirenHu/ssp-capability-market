/**
 * SSP Service Adapter for ssp-cap-sealed-evidence-report-verifier
 * Binds manifest tools to sandboxed sealed-report hash/claim verification,
 * SARIF 2.1.0 output, and Ed25519 detached manifest signing/verification.
 */
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Of, sha256OfBytes } from './core/lib/types/ledger.js';
import { listReportFiles } from './core/lib/types/report-files.js';
import { signManifestText, verifyManifestSignature } from './core/lib/types/signature.js';
import {
  buildVerificationReport,
  manifestHasBundledEvidence,
  renderSarif,
  verifySealedReport,
} from './core/lib/types/verify-sealed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

async function readSandboxedUtf8(absOrRelPath, sandbox) {
  const safePath = sandbox.resolve(absOrRelPath, { mustExist: true, allowRoot: false });
  return readFile(safePath, 'utf8');
}

async function readLedgerEvidence(ledgerRoot, record, sandbox) {
  if (!/^[0-9a-f]{64}$/u.test(record.sha256)) {
    throw new Error(`Manifest evidence "${record.id}" has invalid sha256; refusing to read outside objects/`);
  }
  const objPath = sandbox.resolve(path.join(ledgerRoot, 'objects', record.sha256), { mustExist: false, allowRoot: false });
  let content;
  try {
    content = await readFile(objPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { content: '', integrity: 'missing' };
    throw err;
  }
  return { content, integrity: sha256Of(content) === record.sha256 ? 'ok' : 'tampered' };
}

async function readLedgerSourceBlob(ledgerRoot, hash, sandbox) {
  if (!/^[0-9a-f]{64}$/u.test(hash)) {
    throw new Error(`Manifest sourceFile has invalid sha256; refusing to read outside blobs/`);
  }
  const blobPath = sandbox.resolve(path.join(ledgerRoot, 'blobs', hash), { mustExist: false, allowRoot: false });
  let content;
  try {
    content = await readFile(blobPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { bytes: 0, integrity: 'missing' };
    throw err;
  }
  return { bytes: content.byteLength, integrity: sha256OfBytes(content) === hash ? 'ok' : 'tampered' };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));

  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      handler,
    };
  };

  return [
    mkTool('verify_sealed_report', async (args, { sandbox }) => {
      if (!args || typeof args.report_dir !== 'string') {
        throw new Error('Missing required string parameter: report_dir');
      }
      // 1) Resolve all path parameters inside --data sandbox FIRST.
      const resolvedReportDir = sandbox.resolve(args.report_dir, { mustExist: true, allowRoot: true });
      if (!fs.statSync(resolvedReportDir).isDirectory()) {
        throw new Error(`report_dir must be a directory inside --data: ${args.report_dir}`);
      }
      const resolvedLedgerDir = args.ledger_dir !== undefined && String(args.ledger_dir).trim() !== ''
        ? sandbox.resolve(args.ledger_dir, { mustExist: true, allowRoot: true })
        : null;
      const resolvedPubKeyPath = args.public_key_path !== undefined && String(args.public_key_path).trim() !== ''
        ? sandbox.resolve(args.public_key_path, { mustExist: true, allowRoot: false })
        : null;

      const relReportDir = sandbox.toRelative(resolvedReportDir);
      const manifestAbs = path.join(resolvedReportDir, 'manifest.json');
      if (!fs.existsSync(manifestAbs)) {
        // Check directory entries for symlink escapes even when no manifest exists
        const entries = fs.readdirSync(resolvedReportDir);
        for (const e of entries) {
          sandbox.assertNoSymlinkEscape(path.join(resolvedReportDir, e));
        }
        return {
          ok: false,
          verified: false,
          status: 'NO_SEALED_REPORT_FOUND',
          seal_valid: false,
          seal_hash: null,
          signature_valid: null,
          claims_summary: { checked: 0, matched: 0, recheck_mode: 'no_report', checks: [] },
          findings: [
            {
              rule_id: 'missing-sealed-manifest',
              level: 'error',
              message: `No sealed manifest.json found in report_dir (${relReportDir})`,
              artifact: 'manifest.json',
            },
          ],
          report_dir: relReportDir,
          prompt_injection_flags: [],
        };
      }

      const manifestText = await readSandboxedUtf8(manifestAbs, sandbox);
      const parsedManifest = JSON.parse(manifestText);
      const sealHash = sha256Of(manifestText);
      const expectedSeal = typeof args.expected_seal_sha256 === 'string' && args.expected_seal_sha256.trim() !== ''
        ? args.expected_seal_sha256.trim().toLowerCase()
        : null;

      const evidenceById = new Map(
        (Array.isArray(parsedManifest.evidence) ? parsedManifest.evidence : []).map((r) => [r.id, r])
      );
      const claimRecheck = resolvedLedgerDir !== null || manifestHasBundledEvidence(parsedManifest)
        ? 'rechecked'
        : 'skipped-no-ledger';

      let signature;
      if (resolvedPubKeyPath !== null) {
        const publicKeyPem = await readSandboxedUtf8(resolvedPubKeyPath, sandbox);
        const sigAbs = path.join(resolvedReportDir, 'signature.json');
        if (!fs.existsSync(sigAbs)) {
          signature = {
            present: false,
            checked: true,
            ok: false,
            reason: 'signature.json is missing from the report directory',
          };
        } else {
          const sigText = await readSandboxedUtf8(sigAbs, sandbox);
          const v = verifyManifestSignature(manifestText, sigText, publicKeyPem);
          signature = {
            present: true,
            checked: true,
            ok: v.ok,
            ...(v.reason === undefined ? {} : { reason: v.reason }),
            ...(v.keyFingerprint === undefined ? {} : { keyFingerprint: v.keyFingerprint }),
            ...(v.sealHashMatches === undefined ? {} : { sealHashMatches: v.sealHashMatches }),
            ...(v.signedAt === undefined ? {} : { signedAt: v.signedAt }),
          };
        }
      }

      const deps = {
        readFile: (file) => readSandboxedUtf8(file, sandbox),
        readEvidenceContent: async (id) => {
          if (resolvedLedgerDir === null) return undefined;
          const record = evidenceById.get(id);
          if (record === undefined) return undefined;
          return readLedgerEvidence(resolvedLedgerDir, record, sandbox);
        },
        listFiles: async (dir) => {
          const listed = await listReportFiles(dir);
          for (const rel of listed) {
            sandbox.assertNoSymlinkEscape(path.join(dir, rel));
          }
          return listed;
        },
        ...(resolvedLedgerDir === null
          ? {}
          : { readSourceBlob: (hash) => readLedgerSourceBlob(resolvedLedgerDir, hash, sandbox) }),
      };

      const coreResult = await verifySealedReport(resolvedReportDir, expectedSeal ?? sealHash, deps);
      const report = buildVerificationReport(coreResult, relReportDir, expectedSeal, claimRecheck, signature);
      const sarifObj = JSON.parse(renderSarif(report));

      // Scan report markdown & claim texts for untrusted prompt-injection indicators
      const promptInjectionFlags = [];
      const reportMdAbs = path.join(resolvedReportDir, 'report.md');
      if (fs.existsSync(reportMdAbs)) {
        const mdText = await readSandboxedUtf8(reportMdAbs, sandbox);
        const mdCheck = sandbox.sanitizeUntrustedText(mdText, { field: 'report.md', maxLength: 65536 });
        if (mdCheck.flagged) promptInjectionFlags.push(...mdCheck.flags);
      }
      if (Array.isArray(parsedManifest.claims)) {
        for (const c of parsedManifest.claims) {
          if (typeof c?.text === 'string') {
            const cCheck = sandbox.sanitizeUntrustedText(c.text, { field: `claim:${c.id || 'unknown'}` });
            if (cCheck.flagged) promptInjectionFlags.push(...cCheck.flags);
          }
        }
      }

      const sealValid =
        (report.sealHashMatches !== false) &&
        report.reportHashMatches &&
        report.journalHashesMatch &&
        report.filesHashMatches &&
        report.sourceFilesMatch;

      const findings = (sarifObj.runs?.[0]?.results || []).map((r) => ({
        rule_id: r.ruleId,
        level: r.level,
        message: r.message?.text || '',
        artifact: r.locations?.[0]?.physicalLocation?.artifactLocation?.uri || null,
      }));

      const format = args.format === 'sarif' ? 'sarif' : 'json';
      return {
        ok: report.ok,
        verified: report.ok,
        status: report.ok ? 'VERIFIED' : 'VERIFICATION_FAILED',
        seal_valid: sealValid,
        seal_hash: report.sealHash,
        signature_valid: signature === undefined ? null : signature.ok,
        signature: signature ?? null,
        claims_summary: {
          checked: report.claimsChecked,
          matched: report.claimsMatched,
          recheck_mode: report.claimRecheck,
          checks: report.claimChecks,
        },
        findings,
        ...(format === 'sarif' ? { sarif: sarifObj } : {}),
        report,
        prompt_injection_flags: promptInjectionFlags,
      };
    }),

    mkTool('sign_and_verify_manifest', async (args, { sandbox }) => {
      if (!args || typeof args !== 'object') {
        throw new Error('Input arguments object is required');
      }
      const action = args.action;
      if (action !== 'sign' && action !== 'verify') {
        throw new Error('action must be "sign" or "verify"');
      }
      if (typeof args.manifest_path !== 'string' || typeof args.key_path !== 'string') {
        throw new Error('manifest_path and key_path must be strings inside --data');
      }

      const manifestAbs = sandbox.resolve(args.manifest_path, { mustExist: true, allowRoot: false });
      const keyAbs = sandbox.resolve(args.key_path, { mustExist: true, allowRoot: false });
      const defaultSigRel = path.join(path.dirname(sandbox.toRelative(manifestAbs)), 'signature.json');
      const sigRelOrInput = typeof args.signature_path === 'string' && args.signature_path.trim() !== ''
        ? args.signature_path
        : defaultSigRel;
      const sigAbs = sandbox.resolve(sigRelOrInput, { mustExist: action === 'verify', allowRoot: false });

      const manifestText = await readFile(manifestAbs, 'utf8');
      const keyPem = await readFile(keyAbs, 'utf8');

      if (action === 'sign') {
        const { text, file } = signManifestText(manifestText, keyPem);
        fs.mkdirSync(path.dirname(sigAbs), { recursive: true });
        const tmp = `${sigAbs}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, sigAbs);
        return {
          ok: true,
          action: 'sign',
          signature_path: sandbox.toRelative(sigAbs),
          seal_hash: file.sealHash,
          fingerprint: file.keyFingerprint,
          signature_valid: true,
          signed_at: file.signedAt,
        };
      }

      const signatureText = await readFile(sigAbs, 'utf8');
      const verification = verifyManifestSignature(manifestText, signatureText, keyPem);
      return {
        ok: verification.ok,
        action: 'verify',
        signature_path: sandbox.toRelative(sigAbs),
        fingerprint: verification.keyFingerprint ?? null,
        signature_valid: verification.ok,
        seal_hash_matches: verification.sealHashMatches ?? false,
        signed_at: verification.signedAt ?? null,
        reason: verification.reason ?? null,
      };
    }),
  ];
}
