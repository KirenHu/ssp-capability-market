import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readArSource } from './core/lib/core/source.js';
import { ingestArCsv } from './core/lib/core/ar.js';
import { buildAgingContext, toAgingReport } from './core/lib/core/aging.js';
import { exportCsv } from './core/lib/core/export.js';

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

async function loadCsvText(input, sandbox) {
  if (typeof input.csv_text === 'string' && input.csv_text.trim().length > 0) {
    return { text: input.csv_text, empty: false };
  }
  if (typeof input.csv_path === 'string' && input.csv_path.trim().length > 0) {
    const abs = sandbox.resolve(input.csv_path, { mustExist: true, allowRoot: true });
    sandbox.assertNoSymlinkEscape(abs);
    if (fs.statSync(abs).isDirectory()) {
      const csvFiles = fs.readdirSync(abs).filter((f) => f.toLowerCase().endsWith('.csv'));
      if (csvFiles.length === 0) return { text: '', empty: true };
      const first = sandbox.resolve(path.join(abs, csvFiles[0]), { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(first);
      return { text: await readArSource(first), empty: false };
    }
    return { text: await readArSource(abs), empty: false };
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
    mk('ar_aging_analyze', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const loaded = await loadCsvText(input, sandbox);
      const asOf = input.as_of_date || new Date().toISOString().slice(0, 10);
      if (loaded.empty) {
        return { ok: true, empty: true, as_of: asOf, totals: { invoices: 0, open_invoices: 0, outstanding_cents: 0, overdue_cents: 0 }, buckets: [], top_customers: [] };
      }
      const dataset = ingestArCsv(loaded.text);
      const ctx = buildAgingContext(dataset, asOf);
      const report = toAgingReport(ctx, input.top_n ?? 20);
      const piFlags = [];
      for (const c of ctx.customers) {
        const res = sandbox.sanitizeUntrustedText(c.customer, { field: 'customer' });
        if (res.flagged) piFlags.push(...res.flags);
      }
      return { ok: true, ...report, prompt_injection_flags: piFlags };
    }),

    mk('ar_aging_export_csv', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (typeof input.out_path !== 'string' || !input.out_path.trim()) {
        throw new Error('Missing required string parameter: out_path');
      }
      const outAbs = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
      const loaded = await loadCsvText(input, sandbox);
      if (loaded.empty) throw new Error('Missing csv_path or csv_text input');
      const dataset = ingestArCsv(loaded.text);
      const ctx = buildAgingContext(dataset, input.as_of_date || new Date().toISOString().slice(0, 10));
      const csvBody = exportCsv(ctx, input.layout || 'summary');
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, csvBody, 'utf8');
      return {
        ok: true,
        out_path: sandbox.toRelative(outAbs),
        layout: input.layout || 'summary',
        bytes: Buffer.byteLength(csvBody, 'utf8'),
        open_invoices: ctx.open.length,
        outstanding_cents: ctx.totals.outstandingCents,
      };
    }),
  ];
}
