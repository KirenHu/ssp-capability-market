/**
 * SSP Service Adapter for ssp-cap-cn-einvoice-expense-packer
 * Binds manifest tool declarations to sandboxed deterministic core operations.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dedupAndAuditInvoices,
  generateA4LayoutPdf,
  generateReimbursementSheet,
  matchInvoicesWithSlips,
  scanExpenseFolder,
} from './core/engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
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
    mkTool('expense_scan_folder', async (args, { sandbox }) => {
      if (!args || typeof args.folder_path !== 'string') {
        throw new Error('Missing required string parameter: folder_path');
      }
      const scan = await scanExpenseFolder(args.folder_path, sandbox);
      return {
        folder: scan.folder,
        invoice_count: scan.invoices.length,
        slip_count: scan.slips.length,
        warning_count: scan.warnings.length,
        invoices: scan.invoices,
        slips: scan.slips,
        warnings: scan.warnings,
        prompt_injection_flags: scan.promptInjectionFlags,
      };
    }),

    mkTool('expense_dedup_invoices', async (args, { sandbox }) => {
      if (!args || typeof args.folder_path !== 'string') {
        throw new Error('Missing required string parameter: folder_path');
      }
      const scan = await scanExpenseFolder(args.folder_path, sandbox);
      const dedup = dedupAndAuditInvoices(scan.invoices);
      return {
        unique_count: dedup.uniqueInvoices.length,
        duplicate_count: dedup.duplicateFiles.length,
        gross_scanned_total_fen: dedup.grossScannedTotalFen,
        duplicate_excluded_total_fen: dedup.duplicateExcludedTotalFen,
        net_total_fen: dedup.netTotalFen,
        net_total_cny: dedup.netTotalFormatted,
        risk_flag_count: dedup.riskFlags.length,
        risk_flags: dedup.riskFlags,
        duplicate_files: dedup.duplicateFiles,
        unique_invoices: dedup.uniqueInvoices,
        warnings: scan.warnings,
        prompt_injection_flags: scan.promptInjectionFlags,
      };
    }),

    mkTool('expense_match_slips', async (args, { sandbox }) => {
      if (!args || typeof args.folder_path !== 'string') {
        throw new Error('Missing required string parameter: folder_path');
      }
      const maxDays = args.max_date_diff_days === undefined ? 3 : Number(args.max_date_diff_days);
      if (!Number.isInteger(maxDays) || maxDays < 0) {
        throw new Error('max_date_diff_days must be a non-negative integer');
      }
      const tolFen = args.amount_tolerance_fen === undefined ? 0 : Number(args.amount_tolerance_fen);
      if (!Number.isInteger(tolFen) || tolFen < 0) {
        throw new Error('amount_tolerance_fen must be a non-negative integer');
      }
      const scan = await scanExpenseFolder(args.folder_path, sandbox);
      const dedup = dedupAndAuditInvoices(scan.invoices);
      const match = matchInvoicesWithSlips(dedup.uniqueInvoices, scan.slips, maxDays, BigInt(tolFen));
      return {
        matched_count: match.matched.length,
        unmatched_invoice_count: match.unmatchedInvoices.length,
        unmatched_slip_count: match.unmatchedSlips.length,
        matched: match.matched,
        unmatched_invoices: match.unmatchedInvoices,
        unmatched_slips: match.unmatchedSlips,
        warnings: scan.warnings,
        prompt_injection_flags: scan.promptInjectionFlags,
      };
    }),

    mkTool('expense_fill_sheet', async (args, { sandbox }) => {
      if (!args || typeof args.folder_path !== 'string' || typeof args.output_path !== 'string') {
        throw new Error('Missing required string parameters: folder_path, output_path');
      }
      const scan = await scanExpenseFolder(args.folder_path, sandbox);
      const dedup = dedupAndAuditInvoices(scan.invoices);
      const res = await generateReimbursementSheet(dedup, args.output_path, sandbox);
      return {
        output_path: res.outputPath,
        row_count: res.rowCount,
        net_total_fen: res.netTotalFen,
        net_total_cny: res.netTotalFormatted,
        warnings: scan.warnings,
      };
    }),

    mkTool('expense_merge_a4_pdf', async (args, { sandbox }) => {
      if (!args || typeof args.folder_path !== 'string' || typeof args.output_path !== 'string') {
        throw new Error('Missing required string parameters: folder_path, output_path');
      }
      const scan = await scanExpenseFolder(args.folder_path, sandbox);
      const dedup = dedupAndAuditInvoices(scan.invoices);
      const res = await generateA4LayoutPdf(dedup.uniqueInvoices, args.output_path, sandbox, args.layout ?? '2-up-portrait');
      return {
        output_path: res.outputPath,
        layout: res.layout,
        page_count: res.pageCount,
        size_bytes: res.sizeBytes,
        warnings: scan.warnings,
      };
    }),
  ];
}
