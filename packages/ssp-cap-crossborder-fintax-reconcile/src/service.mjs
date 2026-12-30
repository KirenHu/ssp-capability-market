/**
 * SSP Service Adapter for ssp-cap-crossborder-fintax-reconcile
 * Binds manifest tools to sandboxed cross-border statement parsing, Stage-3 reconciliation,
 * BigInt tax calculations, report export, and tenant-local history persistence.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculate } from './core/lib/calc.js';
import { parsePlatformStatement } from './core/lib/statement.js';
import {
  buildConsolidatedReconcile,
  exportDiagnosticReport,
  normalizeFxMap,
  serializeSummary,
} from './core/lib/report.js';
import { buildArchiveKpis, getArchiveMonth } from './core/lib/archive_kpis.js';
import { createHistoryStore, saveSnapshot } from './core/lib/history.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const STATEMENT_EXT_RE = /\.(csv|tsv|xlsx)$/i;

function collectStatementFiles(dirAbs, sandbox, out = []) {
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dirAbs, entry.name);
    const realAbs = sandbox.assertNoSymlinkEscape(abs);
    const st = fs.statSync(realAbs);
    if (st.isDirectory()) {
      collectStatementFiles(realAbs, sandbox, out);
    } else if (st.isFile() && STATEMENT_EXT_RE.test(entry.name)) {
      out.push(realAbs);
    }
  }
  return out;
}

function scanTextFileForPromptInjection(absPath, relLabel, sandbox, flagsOut) {
  if (!/\.(csv|tsv|txt)$/i.test(absPath)) return;
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const check = sandbox.sanitizeUntrustedText(raw, { field: `statement:${relLabel}`, maxLength: 65536 });
    if (check.flagged) flagsOut.push(...check.flags);
  } catch {
    // Binary or unreadable text skipped here; statement parser handles encoding validation.
  }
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
    mkTool('run_crossborder_tax_calc', async (args) => {
      if (!args || typeof args.scenario !== 'string' || args.scenario.trim() === '') {
        throw new Error('Missing required string parameter: scenario');
      }
      if (!args.params || typeof args.params !== 'object' || Array.isArray(args.params)) {
        throw new Error('Missing required object parameter: params');
      }
      const scenario = args.scenario.trim();
      const result = calculate(scenario, args.params);
      return {
        ok: true,
        scenario,
        result,
      };
    }),

    mkTool('reconcile_crossborder_statements', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};

      // 1) Always validate path arguments against tenant sandbox FIRST.
      let resolvedFolder = null;
      if (input.folder_path !== undefined) {
        resolvedFolder = sandbox.resolve(input.folder_path, { mustExist: true, allowRoot: true });
        if (!fs.statSync(resolvedFolder).isDirectory()) {
          throw new Error(`folder_path must point to a directory inside --data: ${input.folder_path}`);
        }
      }

      if (input.export_path !== undefined && String(input.export_path).trim() !== '') {
        // Pre-validate export_path against sandbox before doing any work.
        const rawExport = String(input.export_path).trim();
        if (!['auto', 'auto.html', 'html', 'auto.md', 'md', 'markdown', 'auto.csv', 'csv'].includes(rawExport.toLowerCase())) {
          sandbox.resolve(rawExport, { mustExist: false, allowRoot: false });
        }
      }

      const resolvedStatements = [];
      if (Array.isArray(input.statement_paths)) {
        for (const p of input.statement_paths) {
          resolvedStatements.push(sandbox.resolve(p, { mustExist: true, allowRoot: false }));
        }
      }

      const resolvedBankReceipts = [];
      if (Array.isArray(input.bank_receipt_paths)) {
        for (const p of input.bank_receipt_paths) {
          resolvedBankReceipts.push(sandbox.resolve(p, { mustExist: true, allowRoot: false }));
        }
      }

      if (resolvedFolder) {
        const discovered = collectStatementFiles(resolvedFolder, sandbox);
        const alreadyListed = new Set([...resolvedStatements, ...resolvedBankReceipts]);
        for (const f of discovered) {
          if (!alreadyListed.has(f)) resolvedStatements.push(f);
        }
      }

      // Empty folder_path returns a clean empty reconciliation summary (isError: false in MCP smoke).
      if (resolvedStatements.length === 0 && resolvedBankReceipts.length === 0) {
        if (resolvedFolder) {
          return {
            ok: true,
            folder: sandbox.toRelative(resolvedFolder),
            file_count: 0,
            summaries: [],
            consolidated: {
              ready: true,
              coverageComplete: true,
              breakdown: [],
              totals: {
                grossCny: 0,
                refundCny: 0,
                netSalesCny: 0,
                feesCny: 0,
                subsidyCny: 0,
                selfRemitTaxCny: 0,
                reserveCny: 0,
                payoutCny: 0,
                payoutEvidenceCount: 0,
              },
              p0Count: 0,
            },
            stage3: null,
            export_path: null,
            history_saved: false,
            history_path: null,
            prompt_injection_flags: [],
          };
        }
        throw new Error('Provide folder_path, statement_paths, or bank_receipt_paths inside --data.');
      }

      const promptInjectionFlags = [];
      for (const f of [...resolvedStatements, ...resolvedBankReceipts]) {
        scanTextFileForPromptInjection(f, sandbox.toRelative(f), sandbox, promptInjectionFlags);
      }

      const platformHint = typeof input.platform_hint === 'string' && input.platform_hint.trim() !== ''
        ? input.platform_hint.trim().toLowerCase()
        : 'auto';
      const fxRates = normalizeFxMap(input.fx_rates);

      const rawSummaries = [];
      if (resolvedStatements.length > 0) {
        rawSummaries.push(...parsePlatformStatement(resolvedStatements, platformHint));
      }
      if (resolvedBankReceipts.length > 0) {
        rawSummaries.push(...parsePlatformStatement(resolvedBankReceipts, 'bank_receipt'));
      }

      const consolidated = buildConsolidatedReconcile(rawSummaries, {
        fxRates,
        declaredVatSalesCny: input.declared_vat_sales_cny,
        coverageComplete: true,
      });
      const summaries = rawSummaries.map(serializeSummary);
      const stage3 = consolidated.fundChain?.stage3 ?? null;

      let exportedRelPath = null;
      if (input.export_path !== undefined && String(input.export_path).trim() !== '') {
        const exportedAbs = exportDiagnosticReport({
          summaries: rawSummaries,
          consolidated,
          coverage: { complete: true, files: [] },
          exportPath: input.export_path,
          firstInputPath: resolvedStatements[0] || resolvedBankReceipts[0] || null,
          dataDir,
          sandbox,
        });
        if (exportedAbs) exportedRelPath = sandbox.toRelative(exportedAbs);
      }

      let historySaved = false;
      let historyPath = null;
      let historySnapshotId = null;
      if (input.save_history === true) {
        const meta = (input.history_meta && typeof input.history_meta === 'object') ? input.history_meta : {};
        const kpis = buildArchiveKpis(rawSummaries, consolidated, {
          fxRates,
          declaredVatSalesCny: input.declared_vat_sales_cny,
        });
        const inferredMonth = meta.month
          || getArchiveMonth(rawSummaries)
          || rawSummaries.find((s) => /^\d{4}-\d{2}$/.test(s.period || ''))?.period
          || new Date().toISOString().slice(0, 7);
        const isZeroSales = kpis.grossCny === 0 && kpis.refundCny === 0 && kpis.netSalesCny === 0;
        const store = createHistoryStore({ dataDir });
        const saved = saveSnapshot(
          {
            ...kpis,
            month: inferredMonth,
            entityName: meta.entity_name,
            entityKey: meta.entity_key,
            shopLabel: meta.shop_label,
            zeroSalesConfirmed: meta.zero_sales_confirmed ?? isZeroSales,
            conflictMode: meta.conflict_mode || 'append',
          },
          store
        );
        historySaved = !saved.conflict;
        historyPath = sandbox.toRelative(store.filePath);
        historySnapshotId = saved.entry?.id ?? null;
      }

      return {
        ok: true,
        file_count: resolvedStatements.length + resolvedBankReceipts.length,
        summaries,
        consolidated,
        stage3,
        export_path: exportedRelPath,
        history_saved: historySaved,
        history_path: historyPath,
        history_snapshot_id: historySnapshotId,
        prompt_injection_flags: promptInjectionFlags,
      };
    }),
  ];
}
