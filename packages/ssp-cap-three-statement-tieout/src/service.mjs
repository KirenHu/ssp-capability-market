/**
 * SSP Service Adapter for ssp-cap-three-statement-tieout
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStatements, evaluateChecks, normalizeOptions, renderWorkpaper, validateStatements } from './core/statement.mjs';
import { buildEvidenceManifest, renderEvidenceJson } from './core/evidence.mjs';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];

  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(args, { sandbox }) {
        let statementsObj = args?.statements;
        let inputBytes = null;
        let inputLabel = 'inline';

        if (args?.input_path) {
          const resolved = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: true });
          const st = fs.statSync(resolved);
          if (st.isDirectory()) {
            const jsonFiles = fs.readdirSync(resolved).filter((f) => f.endsWith('.json')).sort();
            if (jsonFiles.length === 0) {
              return {
                ok: true,
                clean: true,
                total_checks: 0,
                findings: [],
                summary: { errors: 0, warnings: 0 },
                note: 'No statement JSON files found in directory.',
              };
            }
            const firstFile = path.join(resolved, jsonFiles[0]);
            inputBytes = fs.readFileSync(firstFile);
            inputLabel = sandbox.toRelative(firstFile);
            statementsObj = JSON.parse(inputBytes.toString('utf8'));
          } else {
            inputBytes = fs.readFileSync(resolved);
            inputLabel = sandbox.toRelative(resolved);
            statementsObj = JSON.parse(inputBytes.toString('utf8'));
          }
        } else if (statementsObj !== undefined) {
          inputBytes = Buffer.from(JSON.stringify(statementsObj), 'utf8');
        } else {
          return { ok: false, clean: false, total_checks: 0, findings: [], error: 'Missing required statements object or input_path.' };
        }

        const injectionFlags = [];
        if (statementsObj && typeof statementsObj === 'object') {
          if (typeof statementsObj.entity === 'string') {
            const san = sanitizeUntrustedText(statementsObj.entity, { field: 'statements.entity' });
            if (san.flagged) injectionFlags.push(...san.flags);
          }
        }

        const optsNorm = normalizeOptions({ tolerance: args.tolerance, format: args.format ?? 'json' });
        if (!optsNorm.ok) {
          return { ok: false, clean: false, total_checks: 0, findings: [], error: optsNorm.error, prompt_injection_flags: injectionFlags };
        }
        const val = validateStatements(statementsObj);
        if (!val.ok) {
          return { ok: false, clean: false, total_checks: 0, findings: [], error: val.error, prompt_injection_flags: injectionFlags };
        }

        const evalRes = evaluateChecks(val.model, { tolerance: optsNorm.tolerance });
        const checkRes = checkStatements(statementsObj, { tolerance: optsNorm.tolerance, format: optsNorm.format });
        const workpaperMd = renderWorkpaper(val.model, evalRes, {
          tolerance: optsNorm.tolerance,
          totalChecks: evalRes.totalChecks,
        });

        let outReportRel = null;
        if (args.out_report_path) {
          const dst = sandbox.resolve(args.out_report_path, { mustExist: false, allowRoot: false });
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          const content = optsNorm.format === 'json' ? JSON.stringify(checkRes, null, 2) + '\n' : workpaperMd;
          fs.writeFileSync(dst, content, 'utf8');
          outReportRel = sandbox.toRelative(dst);
        }

        const workpaperBytes = optsNorm.format === 'json'
          ? Buffer.from(JSON.stringify(checkRes, null, 2) + '\n', 'utf8')
          : Buffer.from(workpaperMd, 'utf8');

        const evidenceManifest = buildEvidenceManifest({
          input: { path: inputLabel, bytes: inputBytes },
          workpaper: { path: outReportRel || 'inline', bytes: workpaperBytes, format: optsNorm.format },
          result: checkRes,
          toolVersion: manifest.version,
          generatedAt: args.at || new Date().toISOString(),
          tolerance: optsNorm.tolerance,
        });

        let outEvidenceRel = null;
        if (args.out_evidence_path) {
          const dst = sandbox.resolve(args.out_evidence_path, { mustExist: false, allowRoot: false });
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, renderEvidenceJson(evidenceManifest), 'utf8');
          outEvidenceRel = sandbox.toRelative(dst);
        }

        return {
          ok: true,
          clean: evalRes.clean,
          total_checks: evalRes.totalChecks,
          summary: evalRes.summary,
          findings: evalRes.findings,
          workpaper: optsNorm.format === 'markdown' ? workpaperMd : undefined,
          out_report_path: outReportRel || undefined,
          out_evidence_path: outEvidenceRel || undefined,
          evidence_manifest: evidenceManifest,
          prompt_injection_flags: injectionFlags,
        };
      },
    },
  ];
}
