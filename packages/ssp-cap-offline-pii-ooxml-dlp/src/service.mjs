/**
 * SSP Service Adapter for ssp-cap-offline-pii-ooxml-dlp
 * Zero external dependencies; strictly confines all file I/O & restore delivery to --data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_DISCLAIMER,
  createBaseline,
  scanFile,
  scanText,
  verifyPostMask,
} from './core/audit.mjs';
import { decryptVaultEntry, encryptVaultEntry } from './core/cn-validators.mjs';
import { deliverPlaintext, resolveRestoreDir } from './core/deliver.mjs';
import { redactText } from './core/sanitize.mjs';
import { createStripper } from './core/strip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function parseVaultKey(keyHex) {
  if (typeof keyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(keyHex.trim())) {
    throw new Error('vault_key_hex must be a 64-character hex string (32-byte AES-256 key)');
  }
  return Buffer.from(keyHex.trim(), 'hex');
}

function collectFilesInDir(absDir, sandbox, out = []) {
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(absDir, entry.name);
    sandbox.assertNoSymlinkEscape(full);
    if (entry.isDirectory()) {
      collectFilesInDir(full, sandbox, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

function countByType(findings) {
  const byType = {};
  for (const f of findings) {
    byType[f.ruleId] = (byType[f.ruleId] ?? 0) + 1;
  }
  return byType;
}

function safePromptFlags(text, field, sandbox) {
  const check = sandbox.sanitizeUntrustedText(text, { field, maxLength: 200_000 });
  return check.flags.map((f) => ({
    field: f.field,
    rule: f.rule,
    excerpt: redactText(f.excerpt),
  }));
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
    mkTool('scan_pii_and_secrets', async (args, { sandbox }) => {
      if (!args || typeof args !== 'object') {
        throw new Error('Arguments object is required');
      }
      // Validate all path arguments FIRST so traversal/symlink attempts always raise E_SANDBOX_VIOLATION
      let absTarget = null;
      if (args.file_path !== undefined) {
        absTarget = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: true });
      }
      let baselineHashes = [];
      if (args.baseline_path !== undefined) {
        const absBase = sandbox.resolve(args.baseline_path, { mustExist: true, allowRoot: false });
        const parsed = JSON.parse(fs.readFileSync(absBase, 'utf8'));
        if (Array.isArray(parsed?.hashes)) {
          baselineHashes = parsed.hashes.filter((h) => typeof h === 'string');
        }
      }
      let absWriteBaseline = null;
      if (args.write_baseline_path !== undefined) {
        absWriteBaseline = sandbox.resolve(args.write_baseline_path, { mustExist: false, allowRoot: false });
      }

      const hasText = typeof args.text === 'string';
      if (!hasText && absTarget === null) {
        throw new Error('Provide either text or file_path to scan');
      }
      if (hasText && absTarget !== null) {
        throw new Error('Provide either text or file_path, not both');
      }

      let findings = [];
      let blocked = false;
      let stateSecretDetected = false;
      let filesScanned = 0;
      let urgentProcedure = undefined;
      const promptInjectionFlags = [];

      if (hasText) {
        const rep = scanText(args.text, { baselineHashes, entryPath: '<inline>' });
        findings = rep.findings;
        blocked = rep.blocked;
        stateSecretDetected = rep.stateSecretDetected;
        urgentProcedure = rep.urgentProcedure;
        promptInjectionFlags.push(...safePromptFlags(args.text, '<inline>', sandbox));
      } else {
        const st = fs.statSync(absTarget);
        const targets = st.isDirectory() ? collectFilesInDir(absTarget, sandbox) : [absTarget];
        for (const fpath of targets) {
          sandbox.assertNoSymlinkEscape(fpath);
          const rel = sandbox.toRelative(fpath);
          const rep = await scanFile(fpath, { baselineHashes });
          filesScanned += 1;
          for (const item of rep.findings) {
            findings.push({
              ...item,
              file: rel,
            });
          }
          if (rep.blocked) blocked = true;
          if (rep.stateSecretDetected) {
            stateSecretDetected = true;
            urgentProcedure = rep.urgentProcedure;
          }
          if (rep.fileType === 'text') {
            const raw = fs.readFileSync(fpath, 'utf8');
            promptInjectionFlags.push(...safePromptFlags(raw, rel, sandbox));
          }
        }
      }

      let baselineWritten = undefined;
      if (absWriteBaseline !== null) {
        const baselineObj = createBaseline({ findings });
        fs.mkdirSync(path.dirname(absWriteBaseline), { recursive: true });
        fs.writeFileSync(absWriteBaseline, JSON.stringify(baselineObj, null, 2) + '\n', 'utf8');
        baselineWritten = sandbox.toRelative(absWriteBaseline);
      }

      return {
        ok: !blocked,
        blocked,
        entity_count: findings.length,
        by_type: countByType(findings),
        findings,
        state_secret_detected: stateSecretDetected,
        ...(urgentProcedure ? { urgent_procedure: urgentProcedure } : {}),
        files_scanned: filesScanned,
        ...(baselineWritten ? { baseline_written: baselineWritten } : {}),
        prompt_injection_flags: promptInjectionFlags,
        disclaimer: AUDIT_DISCLAIMER,
      };
    }),

    mkTool('mask_and_verify_text', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args !== 'object') {
        throw new Error('Arguments object is required');
      }
      // Validate path arguments FIRST
      let absInput = null;
      if (args.file_path !== undefined) {
        absInput = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: false });
      }
      let absOutput = null;
      if (args.out_path !== undefined) {
        absOutput = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
      }

      const action = args.action;
      if (action !== 'mask' && action !== 'unmask' && action !== 'verify_post_mask') {
        throw new Error(`Invalid action: ${String(action)} (expected mask, unmask, or verify_post_mask)`);
      }

      let inputText;
      if (absInput !== null) {
        sandbox.assertNoSymlinkEscape(absInput);
        const st = fs.statSync(absInput);
        if (!st.isFile()) throw new Error('file_path must point to a regular file');
        inputText = fs.readFileSync(absInput, 'utf8');
      } else if (typeof args.text === 'string') {
        inputText = args.text;
      } else {
        throw new Error('Provide either text or file_path');
      }

      if (action === 'verify_post_mask') {
        const res = verifyPostMask(inputText);
        return {
          ok: res.clean,
          action,
          post_mask_clean: res.clean,
          residual_count: res.residualCount,
          residual_rule_ids: res.residualRuleIds,
        };
      }

      if (action === 'mask') {
        const entities = Array.isArray(args.entities) && args.entities.length > 0
          ? args.entities
          : ['phone', 'email', 'id-card', 'bank-card', 'key', 'ip'];
        const stripper = createStripper({ entities });
        const masked = stripper.stripInto(inputText);
        const postCheck = verifyPostMask(masked.text);

        let vaultPayload = undefined;
        if (args.vault_key_hex !== undefined) {
          const key32 = parseVaultKey(args.vault_key_hex);
          vaultPayload = encryptVaultEntry(JSON.stringify(stripper.mapping()), key32);
        }

        let outRel = undefined;
        if (absOutput !== null) {
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, masked.text, 'utf8');
          outRel = sandbox.toRelative(absOutput);
        }

        return {
          ok: true,
          action,
          masked_text: masked.text,
          replacements: masked.replaced,
          distribution: masked.distribution,
          post_mask_clean: postCheck.clean,
          residual_count: postCheck.residualCount,
          residual_rule_ids: postCheck.residualRuleIds,
          ...(vaultPayload ? { vault_payload: vaultPayload } : {}),
          ...(outRel ? { out_path: outRel } : {}),
        };
      }

      // action === 'unmask'
      if (!args.vault_payload || typeof args.vault_payload !== 'object') {
        throw new Error('unmask requires vault_payload');
      }
      let mapping;
      if (args.vault_payload.alg === 'aes-256-gcm') {
        const key32 = parseVaultKey(args.vault_key_hex);
        const decryptedJson = decryptVaultEntry(args.vault_payload, key32);
        mapping = JSON.parse(decryptedJson);
      } else if (args.vault_payload.mapping && typeof args.vault_payload.mapping === 'object') {
        mapping = args.vault_payload.mapping;
      } else {
        throw new Error('vault_payload must be an AES-256-GCM sealed payload or contain a mapping object');
      }

      const stripper = createStripper();
      stripper.loadMapping(mapping);
      const placeholders = stripper.placeholdersIn(inputText);
      const restored = stripper.restore(inputText);

      // Controlled file delivery strictly inside <dataDir>/restore (0700/0600, symlink refusal)
      if (typeof args.deliver_session_id === 'string' && args.deliver_session_id.trim() !== '') {
        const restoreDir = resolveRestoreDir(dataDir);
        const delivered = await deliverPlaintext({
          dir: restoreDir,
          sessionId: args.deliver_session_id.trim(),
          text: restored,
        });
        return {
          ok: true,
          action,
          restored_path: sandbox.toRelative(delivered.path),
          restored_bytes: delivered.bytes,
          replacements: placeholders.length,
        };
      }

      let outRel = undefined;
      if (absOutput !== null) {
        fs.mkdirSync(path.dirname(absOutput), { recursive: true });
        fs.writeFileSync(absOutput, restored, { encoding: 'utf8', mode: 0o600 });
        outRel = sandbox.toRelative(absOutput);
      }

      return {
        ok: true,
        action,
        restored_text: restored,
        replacements: placeholders.length,
        ...(outRel ? { out_path: outRel } : {}),
      };
    }),
  ];
}
