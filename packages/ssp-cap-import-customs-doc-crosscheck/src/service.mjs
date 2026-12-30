/**
 * SSP Service Adapter for ssp-cap-import-customs-doc-crosscheck
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDocuments } from './core/check.js';
import { checkElements } from './core/elements.js';
import { checkCsv } from './core/export.js';
import { safeExportPath } from './core/safe-path.js';
import { parseDocumentSet } from './core/set.js';
import { runImportCustomsCheckV2 } from './core/v2-compliance-v2.js';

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

function checkHs10(rawHs) {
  if (rawHs === undefined || rawHs === null) return { valid: false, reason: 'missing_hs_code' };
  const digits = String(rawHs).replace(/[.\s-]/g, '');
  if (!/^\d{10}$/.test(digits)) {
    return { valid: false, digits, reason: `PRC import HS code requires 10 digits, got ${digits.length} ("${String(rawHs).trim()}")` };
  }
  return { valid: true, digits };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('crosscheck_import_customs_docs', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      let rawText = '';
      if (args?.doc_set_path) {
        const abs = sandbox.resolve(args.doc_set_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(abs).isDirectory()) {
          const files = fs.readdirSync(abs).filter((f) => /\.json$/i.test(f));
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files };
        }
        rawText = fs.readFileSync(abs, 'utf8');
      } else if (args?.documents) {
        rawText = JSON.stringify({ shipment_id: args.shipment_id || 'INLINE', documents: args.documents });
      } else {
        return { ok: true, mode: 'empty_input', pass: false, missing_documents: ['invoice', 'packing_list', 'bill_of_lading', 'customs_declaration'] };
      }

      const set = parseDocumentSet(rawText, { allowPartial: true });
      const result = checkDocuments(set);
      const elements = checkElements(set.documents.customs_declaration || {});

      // Check 10-digit HS code on declaration/invoice
      const hsFindings = [];
      for (const key of ['invoice', 'customs_declaration']) {
        const hsVal = set.documents[key]?.hs_code ?? set.documents[key]?.hsCode;
        if (hsVal !== undefined) {
          const chk = checkHs10(hsVal);
          if (!chk.valid) hsFindings.push({ document: key, ...chk });
        }
      }

      let exportedCsvPath = null;
      if (args?.export_dir) {
        const absDir = sandbox.resolve(args.export_dir, { mustExist: false, allowRoot: false });
        const target = await safeExportPath(absDir, 'customs_crosscheck.csv');
        // Double-check target through tenant sandbox too
        sandbox.resolve(target, { mustExist: false, allowRoot: false });
        fs.writeFileSync(target, checkCsv(result), 'utf8');
        exportedCsvPath = sandbox.toRelative(target);
      }

      return {
        ...result,
        declaration_elements: elements,
        hs10_findings: hsFindings,
        exported_csv_path: exportedCsvPath,
        pass: result.pass && hsFindings.length === 0,
      };
    }),

    mkTool('validate_customs_declaration_elements', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const items = Array.isArray(args?.items) ? args.items : [];
      const itemReports = items.map((item, idx) => {
        const obj = (item && typeof item === 'object') ? item : {};
        const hsCheck = checkHs10(obj.hs_code ?? obj.hsCode);
        const headerElements = checkElements(obj);
        const requiredLineFields = ['hs_code', 'brand', 'model', 'origin_country', 'quantity'];
        const missingLineFields = requiredLineFields.filter((f) => {
          const v = obj[f];
          return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
        });
        const v2 = runImportCustomsCheckV2({ fields: obj });
        return {
          index: idx,
          hs10_valid: hsCheck.valid,
          hs10_reason: hsCheck.reason || null,
          missing_line_fields: missingLineFields,
          header_elements: headerElements,
          compliance_v2: v2,
          valid: hsCheck.valid && missingLineFields.length === 0 && v2.passedDeterministicGate,
        };
      });
      return {
        item_count: itemReports.length,
        all_valid: itemReports.every((r) => r.valid),
        items: itemReports,
      };
    }),
  ];
}
