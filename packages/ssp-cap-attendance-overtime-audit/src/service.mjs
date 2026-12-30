import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAttendanceSource } from './core/lib/core/source.js';
import { ingestAttendanceCsv } from './core/lib/core/ingest.js';
import { buildAttendanceCheck } from './core/lib/core/check.js';
import { writeAttendanceExport, defaultExportFilename } from './core/lib/core/export.js';
import { runAttendanceComplianceV2 } from './core/lib/v2-compliance-v2.js';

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

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('audit_attendance_overtime', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);

      let csvText = typeof input.csv_text === 'string' ? input.csv_text : '';
      if (!csvText.trim() && typeof input.csv_path === 'string' && input.csv_path.trim()) {
        const abs = sandbox.resolve(input.csv_path, { mustExist: true, allowRoot: true });
        sandbox.assertNoSymlinkEscape(abs);
        if (fs.statSync(abs).isDirectory()) {
          const csvFiles = fs.readdirSync(abs).filter((f) => f.toLowerCase().endsWith('.csv'));
          if (csvFiles.length === 0) {
            return { ok: true, empty: true, totals: { employees: 0, days: 0, violations: 0 }, employees: [], issues: [] };
          }
          const first = sandbox.resolve(path.join(abs, csvFiles[0]), { mustExist: true, allowRoot: false });
          sandbox.assertNoSymlinkEscape(first);
          csvText = await readAttendanceSource(first);
        } else {
          csvText = await readAttendanceSource(abs);
        }
      }
      if (!csvText.trim()) {
        return { ok: true, empty: true, totals: { employees: 0, days: 0, violations: 0 }, employees: [], issues: [] };
      }

      const ledger = ingestAttendanceCsv(csvText);
      const report = buildAttendanceCheck(ledger, input.rules || {});
      let exported = null;
      if (input.export_dir) {
        const expDir = sandbox.resolve(input.export_dir, { mustExist: false, allowRoot: false });
        const filename = input.export_filename || defaultExportFilename(report.period);
        // Check symlink escape on target inside sandbox as well
        const candidateTarget = path.join(expDir, filename);
        if (fs.existsSync(candidateTarget) && fs.lstatSync(candidateTarget).isSymbolicLink()) {
          sandbox.assertNoSymlinkEscape(candidateTarget);
        }
        exported = await writeAttendanceExport(report, expDir, filename);
        exported.path = sandbox.toRelative(exported.path);
      }
      return { ok: true, ...report, exported };
    }),

    mk('check_statutory_overtime_cap', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const records = Array.isArray(input.records) ? input.records : [];
      const results = records.map((rec) => {
        const monthlyOt = Number(rec.monthlyOvertimeHours ?? rec.monthly_overtime_hours ?? 0);
        const doc = { fields: { monthlyOvertimeHours: monthlyOt, employee: rec.employee || 'unknown' } };
        const res = runAttendanceComplianceV2(doc, undefined, { asOfDate: rec.as_of_date || '2026-06-01', offlineOnly: true });
        return { employee: rec.employee || 'unknown', monthly_overtime_hours: monthlyOt, ...res };
      });
      return { ok: true, count: results.length, all_passed: results.every((r) => r.passedDeterministicGate), results };
    }),
  ];
}
