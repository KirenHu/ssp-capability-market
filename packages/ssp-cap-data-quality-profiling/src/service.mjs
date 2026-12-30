/**
 * SSP Service Adapter for ssp-cap-data-quality-profiling
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTable, loadDocument } from './core/dataset.js';
import { profileTable } from './core/profile.js';
import { applyCleanRules, serializeDelimited } from './core/clean.js';
import { computeCleanContract } from './core/contract.js';
import { parseTableSchema } from './core/schema.js';
import { verifyTable, checkCitations } from './core/verify.js';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const ALLOWED_EXTENSIONS = ['.csv', '.tsv', '.json', '.jsonl', '.csv.gz', '.tsv.gz', '.json.gz', '.jsonl.gz'];

function makeConfig(maxRows = 200000) {
  return {
    maxFileSizeMB: 50,
    maxRows: Number(maxRows) || 200000,
    allowedExtensions: ALLOWED_EXTENSIONS,
  };
}

function serializeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function serializeTableByExt(table, outPath) {
  const lower = outPath.toLowerCase();
  if (lower.endsWith('.json')) {
    return JSON.stringify(table.rows, null, 2) + '\n';
  }
  if (lower.endsWith('.jsonl')) {
    return table.rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  }
  const sep = lower.endsWith('.tsv') ? '\t' : ',';
  const lines = [table.columns.map(serializeCsvCell).join(sep)];
  for (const row of table.rows) {
    lines.push(table.columns.map((c) => serializeCsvCell(row[c])).join(sep));
  }
  return lines.join('\n') + '\n';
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
    mk('profile_dataset', async (args, { sandbox }) => {
      const resolved = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: true });
      if (fs.statSync(resolved).isDirectory()) {
        const files = fs.readdirSync(resolved).filter((f) => /\.(csv|tsv|json|jsonl)(\.gz)?$/i.test(f));
        if (files.length === 0) {
          return { row_count: 0, columns: [], scorecard: { overall: 100, dimensions: {} }, duplicate_rows: 0, note: 'No dataset files found in directory.' };
        }
        args = { ...args, input_path: path.join(args.input_path, files[0]) };
      }
      const absFile = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: false });
      const cfg = makeConfig(args.max_rows);
      const table = await loadTable(absFile, cfg);
      const prof = profileTable(table, {
        dataset: sandbox.toRelative(absFile),
        generatedAt: new Date(),
      });

      const injectionFlags = [];
      for (const c of table.columns) {
        const san = sanitizeUntrustedText(c, { field: 'column_header' });
        if (san.flagged) injectionFlags.push(...san.flags);
      }

      let outReportRel;
      if (args.out_report_path) {
        const dst = sandbox.resolve(args.out_report_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, JSON.stringify(prof, null, 2) + '\n', 'utf8');
        outReportRel = sandbox.toRelative(dst);
      }

      return {
        row_count: table.rows.length,
        column_count: table.columns.length,
        encoding: table.encoding,
        columns: prof.columns,
        scorecard: prof.scorecard,
        duplicate_rows: prof.duplicateRows ?? 0,
        out_report_path: outReportRel,
        prompt_injection_flags: injectionFlags,
      };
    }),

    mk('clean_dataset', async (args, { sandbox }) => {
      const absFile = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: false });
      const absOut = sandbox.resolve(args.output_path, { mustExist: false, allowRoot: false });
      const table = await loadTable(absFile, makeConfig());
      const cleaned = applyCleanRules(table, args.rules || []);
      const contractDiff = computeCleanContract(cleaned, args.rules || []);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      const lowerOut = absOut.toLowerCase();
      const serialized = lowerOut.endsWith('.json')
        ? JSON.stringify(cleaned.rows, null, 2) + '\n'
        : lowerOut.endsWith('.jsonl')
          ? cleaned.rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
          : serializeDelimited(cleaned.columns, cleaned.rows, lowerOut.endsWith('.tsv') ? '\t' : ',');
      fs.writeFileSync(absOut, serialized, 'utf8');
      return {
        output_path: sandbox.toRelative(absOut),
        rows_in: cleaned.inputRows,
        rows_out: cleaned.outputRows,
        contract_diff: contractDiff,
        logs: cleaned.logs,
      };
    }),

    mk('verify_dataset_contract', async (args, { sandbox }) => {
      const absFile = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: false });
      const cfg = makeConfig();
      const table = await loadTable(absFile, cfg);
      const parsedSchema = args.schema ? parseTableSchema(args.schema, 'input_schema') : undefined;
      const rules = Array.isArray(args.expectations) ? args.expectations : [];

      let verifyReport = null;
      if (rules.length > 0 || parsedSchema !== undefined) {
        verifyReport = verifyTable(table, rules, { schema: parsedSchema, evidenceRowLimit: 20 });
      }

      let citationResults = [];
      if (Array.isArray(args.citations) && args.citations.length > 0) {
        const root = await loadDocument(absFile, cfg);
        citationResults = checkCitations(root, args.citations, 1e-6);
      }

      const ruleViolations = (verifyReport?.results || []).filter((r) => !r.passed);
      const schemaViolations = (verifyReport?.schema?.issues || []);
      const citationViolations = citationResults.filter((c) => !c.passed);
      const allViolations = [...ruleViolations, ...schemaViolations, ...citationViolations];

      return {
        passed: allViolations.length === 0,
        violations: allViolations,
        verify_report: verifyReport,
        citation_results: citationResults,
      };
    }),
  ];
}
