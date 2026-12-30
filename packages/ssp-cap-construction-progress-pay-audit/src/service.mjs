import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestDeclaration, auditBatch, auditSentence } from './core/lib/core/progress.js';
import { parseCents, formatCents, mulBpsHalfUp } from './core/lib/v2-domain-ops.js';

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

function readOptionalCsv(pathVal, textVal, sandbox) {
  if (typeof textVal === 'string' && textVal.trim()) return { text: textVal, empty: false };
  if (typeof pathVal === 'string' && pathVal.trim()) {
    const abs = sandbox.resolve(pathVal, { mustExist: true, allowRoot: true });
    sandbox.assertNoSymlinkEscape(abs);
    if (fs.statSync(abs).isDirectory()) return { text: '', empty: true };
    return { text: fs.readFileSync(abs, 'utf8'), empty: false };
  }
  return { text: '', empty: true };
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
    mk('audit_progress_payment_claim', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const boq = readOptionalCsv(input.boq_csv_path, input.boq_csv_text, sandbox);
      const claim = readOptionalCsv(input.claim_csv_path, input.claim_csv_text, sandbox);
      if (claim.empty) {
        return { ok: true, empty: true, summary: { items: 0, issues: 0, status: 'empty' }, items: [], issues: [] };
      }
      const ingested = ingestDeclaration(claim.text, boq.empty ? undefined : boq.text);
      const audit = auditBatch(ingested.batch || ingested);
      let retention = null;
      if (input.retention_bps !== undefined) {
        const bps = Number(input.retention_bps);
        const curCents = BigInt(audit.summary.period_amount_cents);
        const retCents = mulBpsHalfUp(curCents, bps);
        retention = {
          retention_bps: bps,
          retention_cents: Number(retCents),
          retention_formatted: formatCents(retCents),
          net_payable_cents: Number(curCents - retCents),
          net_payable_formatted: formatCents(curCents - retCents),
        };
      }
      return { ok: true, sentence: auditSentence(audit), ...audit, retention };
    }),

    mk('compute_retention_deduction', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const bps = Number(input.retention_bps);
      if (!Number.isInteger(bps) || bps < 0 || bps > 10000) {
        throw Object.assign(new Error('retention_bps must be an integer between 0 and 10000'), { code: 'INVALID_BPS' });
      }
      const curCents = parseCents(input.current_claim_amount);
      const retCents = mulBpsHalfUp(curCents, bps);
      const netCents = curCents - retCents;
      return {
        ok: true,
        current_claim_cents: Number(curCents),
        current_claim_formatted: formatCents(curCents),
        retention_bps: bps,
        retention_cents: Number(retCents),
        retention_formatted: formatCents(retCents),
        net_payable_cents: Number(netCents),
        net_payable_formatted: formatCents(netCents),
      };
    }),
  ];
}
