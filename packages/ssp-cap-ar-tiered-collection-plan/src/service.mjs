import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCollectionSource } from './core/lib/core/source.js';
import { ingestCollectionCsv, buildCollectionPlan, toPlanReport } from './core/lib/core/collection.js';
import { writeCollectionLetters } from './core/lib/core/letters.js';
import { writeCollectionExport, defaultExportFilename } from './core/lib/core/export.js';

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
      return { text: await readCollectionSource(first), empty: false };
    }
    return { text: await readCollectionSource(abs), empty: false };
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
    mk('ar_collection_plan', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const asOf = input.as_of_date || new Date().toISOString().slice(0, 10);
      const loaded = await loadCsvText(input, sandbox);
      if (loaded.empty) {
        return { ok: true, empty: true, as_of: asOf, customers: [], totals: { chase_amount_cents: 0, chase_invoices: 0 } };
      }
      const dataset = ingestCollectionCsv(loaded.text);
      const ctx = buildCollectionPlan(dataset, { asOf, ladderDays: input.ladder_days });
      const report = toPlanReport(ctx);
      return { ok: true, ...report };
    }),

    mk('ar_collection_generate_artifacts', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const asOf = input.as_of_date || new Date().toISOString().slice(0, 10);
      const loaded = await loadCsvText(input, sandbox);
      if (loaded.empty) throw new Error('Missing csv_path or csv_text input');
      const dataset = ingestCollectionCsv(loaded.text);
      const ctx = buildCollectionPlan(dataset, { asOf, ladderDays: input.ladder_days });

      const out = { ok: true, as_of: ctx.asOf, letters: null, export_csv: null };
      if (input.letters_dir !== null && input.letters_dir !== undefined) {
        const lDir = sandbox.resolve(input.letters_dir, { mustExist: false, allowRoot: false });
        fs.mkdirSync(lDir, { recursive: true });
        out.letters = await writeCollectionLetters(ctx, lDir, input.letter_prefix ?? 'letter');
      }
      if (input.export_csv_path) {
        const csvAbs = sandbox.resolve(input.export_csv_path, { mustExist: false, allowRoot: false });
        const expDir = path.dirname(csvAbs);
        const filename = path.basename(csvAbs) || defaultExportFilename(ctx.asOf);
        fs.mkdirSync(expDir, { recursive: true });
        out.export_csv = await writeCollectionExport(ctx, expDir, filename);
      }
      if (!out.letters && !out.export_csv) {
        const defDir = path.join(dataDir, 'letters');
        fs.mkdirSync(defDir, { recursive: true });
        out.letters = await writeCollectionLetters(ctx, defDir, input.letter_prefix ?? 'letter');
      }
      return out;
    }),
  ];
}
