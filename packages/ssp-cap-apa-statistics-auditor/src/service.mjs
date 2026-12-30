/**
 * SSP Service Adapter for ssp-cap-apa-statistics-auditor
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeText, judgeP, recomputeP } from './core/check.js';
import { findingsToMarkdown, findingsToSarif } from './core/report.js';
import { evaluateGrimWithGate } from './core/v2-grim-and-confidence.js';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function isDecisionError(finding, alpha) {
  if (finding.status !== 'inconsistent' || !finding.reported?.p) return false;
  const repVal = Number(finding.reported.pValue);
  const compVal = Number(finding.recomputed?.p);
  if (!Number.isFinite(repVal) || !Number.isFinite(compVal)) return false;
  const pKind = finding.reported.pKind;
  const repSig = pKind === 'less' ? repVal <= alpha : pKind === 'greater' ? false : repVal < alpha;
  const compSig = compVal < alpha;
  return repSig !== compSig;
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
    mk('audit_apa_statistics', async (args, { sandbox }) => {
      let text = typeof args?.text === 'string' ? args.text : '';
      if (args?.input_path) {
        const resolved = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(resolved).isDirectory()) {
          const files = fs.readdirSync(resolved).filter((f) => /\.(txt|md|tex|html)$/i.test(f));
          if (files.length === 0) {
            return {
              total_found: 0,
              consistent_count: 0,
              inconsistent_count: 0,
              decision_error_count: 0,
              findings: [],
              prompt_injection_flags: [],
            };
          }
          text = fs.readFileSync(path.join(resolved, files[0]), 'utf8');
        } else {
          text = fs.readFileSync(resolved, 'utf8');
        }
      }

      const alpha = args?.alpha === undefined ? 0.05 : Number(args.alpha);
      const oneTailed = Boolean(args?.one_tailed);
      const format = args?.format || 'json';
      const san = sanitizeUntrustedText(text, { field: 'manuscript', maxLength: 500000 });

      const analyzed = analyzeText(text);
      const findings = analyzed.findings.map((f) => {
        const adjusted = { ...f };
        if (oneTailed && ['t', 'r', 'z'].includes(f.kind) && f.recomputed?.p !== undefined) {
          const pOne = f.recomputed.p / 2;
          adjusted.recomputed = { ...f.recomputed, p: pOne };
          if (f.reported?.p) {
            const j = judgeP({ pRaw: f.reported.p, pKind: f.reported.pKind, recomputed: pOne });
            adjusted.status = j.status;
            adjusted.detail = j.detail;
            adjusted.issue = j.issue;
          }
        }
        adjusted.decision_error = isDecisionError(adjusted, alpha);
        return adjusted;
      });

      const summary = {
        total: findings.length,
        consistent: findings.filter((f) => f.status === 'consistent').length,
        inconsistent: findings.filter((f) => f.status === 'inconsistent').length,
        unparsed: findings.filter((f) => f.status === 'unparsed').length,
      };
      const decisionErrors = findings.filter((f) => f.decision_error).length;

      let rendered;
      if (format === 'markdown') {
        rendered = findingsToMarkdown(findings, summary);
      } else if (format === 'sarif') {
        rendered = JSON.stringify(findingsToSarif(findings, manifest.version, text), null, 2);
      }

      let outRel;
      if (args?.out_path) {
        const dst = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, rendered ?? JSON.stringify({ summary, findings }, null, 2), 'utf8');
        outRel = sandbox.toRelative(dst);
      }

      return {
        total_found: summary.total,
        consistent_count: summary.consistent,
        inconsistent_count: summary.inconsistent,
        unparsed_count: summary.unparsed,
        decision_error_count: decisionErrors,
        findings,
        rendered,
        out_path: outRel,
        prompt_injection_flags: san.flags,
      };
    }),

    mk('recompute_stat_pvalue', async (args) => {
      const oneTailed = Boolean(args?.one_tailed);
      const alpha = args?.alpha === undefined ? 0.05 : Number(args.alpha);
      let computed = recomputeP({
        statistic: args.kind,
        value: Number(args.statistic),
        df: Array.isArray(args.df) ? args.df.map(Number) : [],
      });
      if (oneTailed && ['t', 'r', 'z'].includes(args.kind)) {
        computed /= 2;
      }
      const out = { computed_p: computed };
      if (args.reported_p !== undefined) {
        const cmp = args.comparator || '=';
        const pKind = cmp === '<' || cmp === '<=' ? 'less' : cmp === '>' || cmp === '>=' ? 'greater' : 'equal';
        const j = judgeP({ pRaw: String(args.reported_p), pKind, recomputed: computed });
        out.consistent = j.status === 'consistent';
        out.detail = j.detail;
        const repSig = pKind === 'less' ? Number(args.reported_p) <= alpha : pKind === 'greater' ? false : Number(args.reported_p) < alpha;
        out.decision_error = !out.consistent && (repSig !== (computed < alpha));
      }
      return out;
    }),

    mk('check_grim_mean_granularity', async (args) => {
      return evaluateGrimWithGate({
        sampleSize: Number(args.sample_size),
        reportedMean: Number(args.reported_mean),
        decimals: Number(args.decimals),
        isIntegerScale: Boolean(args.is_integer_scale),
      });
    }),
  ];
}
