/**
 * SSP Service Adapter for ssp-cap-loan-apr-schedule-audit
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeText } from './core/csv.mjs';
import { annualizeEffective, annualizeNominal, monthlyIrr } from './core/irr.mjs';
import { createTools } from './core/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function normalizeAnnualRatePct(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return n;
  // Upstream tools expect percentage (e.g. 3.85 for 3.85%); accept fractional decimal (0 < n < 1) too.
  return (n > 0 && n < 1) ? Number((n * 100).toFixed(6)) : n;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const upstreamTools = new Map(createTools().map((t) => [t.name, t]));

  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('loan_real_apr', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (Array.isArray(args.flows)) {
        const mRate = monthlyIrr(args.flows);
        return {
          monthly_irr: mRate,
          nominal_apr: annualizeNominal(mRate),
          effective_ear: annualizeEffective(mRate),
        };
      }
      const upstream = upstreamTools.get('real_apr');
      const payload = {
        principal: Number(args.principal),
        periods: Number(args.term_months),
        ...(args.monthly_payment !== undefined ? { payment: Number(args.monthly_payment) } : {}),
        ...(args.monthly_fee !== undefined ? { monthlyFeeRate: Number(args.monthly_fee) } : {}),
        ...(args.upfront_fee !== undefined ? { upfrontFee: Number(args.upfront_fee) } : {}),
      };
      return await upstream.execute(payload);
    }),

    mkTool('loan_schedule_and_audit', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      // Handle probe directory call { csv_path: '.' } cleanly when principal is omitted
      if (args.csv_path) {
        const absCsv = sandbox.resolve(args.csv_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(absCsv).isDirectory() && args.principal === undefined) {
          const files = fs.readdirSync(absCsv).filter((f) => /.(csv|tsv)$/i.test(f));
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(absCsv), files };
        }
      }
      const action = args.action === 'audit' ? 'audit' : 'schedule';
      const ratePct = normalizeAnnualRatePct(args.annual_rate);
      if (action === 'audit') {
        let csvText = args.csv_text;
        let label = 'inline';
        if (args.csv_path) {
          const absCsv = sandbox.resolve(args.csv_path, { mustExist: true, allowRoot: false });
          const decoded = decodeText(fs.readFileSync(absCsv));
          csvText = typeof decoded === 'string' ? decoded : decoded.text;
          label = sandbox.toRelative(absCsv);
        }
        const upstream = upstreamTools.get('loan_audit');
        return await upstream.execute({
          csvText,
          _sourceLabel: label,
          principal: Number(args.principal),
          annualRate: ratePct,
          periods: Number(args.term_months),
          ...(args.method ? { method: args.method } : {}),
          ...(args.basis ? { basis: args.basis } : {}),
          ...(args.start_date ? { startDate: args.start_date } : {}),
        });
      }
      const upstream = upstreamTools.get('loan_schedule');
      return await upstream.execute({
        principal: Number(args.principal),
        annualRate: ratePct,
        periods: Number(args.term_months),
        ...(args.method ? { method: args.method } : {}),
        ...(args.basis ? { basis: args.basis } : {}),
        ...(args.start_date ? { startDate: args.start_date } : {}),
      });
    }),

    mkTool('loan_prepay_compare_lpr', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const map = { prepay: 'loan_prepay', compare: 'loan_compare', lpr: 'lpr_reset' };
      const target = map[args.action];
      if (!target) throw new Error(`Unsupported action: ${args.action} (expected prepay | compare | lpr)`);
      return await upstreamTools.get(target).execute(args.payload || {});
    }),
  ];
}
