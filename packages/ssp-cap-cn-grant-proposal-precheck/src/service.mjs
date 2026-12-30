import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeGrant } from './core/lib/analyze.js';
import { parseBudgetText } from './core/lib/budget-parse.js';
import { checkBudget } from './core/lib/budget.js';
import { crossCheck } from './core/lib/crosscheck.js';
import { eligibilityQuestions, parseEligibilityPolicy } from './core/lib/eligibility.js';
import { scanMaterials } from './core/lib/pack.js';
import { renderSarif } from './core/lib/report.js';
import { auditGrantProposalV2 } from './core/lib/v2-grant-guard.js';
import { VERSION } from './core/lib/version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('audit_grant_proposal_checklist', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let text = args?.proposal_text;
      if (typeof text !== 'string' && typeof args?.proposal_path === 'string') {
        const abs = sandbox.resolve(args.proposal_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { present: 0, total: 0, coverage: 0, core_missing: [], warnings: [], pii_clean: true, directory: sandbox.toRelative(abs) };
        }
        text = fs.readFileSync(abs, 'utf8');
      }
      if (typeof text !== 'string') throw new Error('Provide proposal_text or proposal_path.');
      const analysis = analyzeGrant(text, {
        scheme: args?.scheme,
        abstractMaxChars: args?.abstract_max_chars,
      });
      const v2 = auditGrantProposalV2({ text });
      const warnings = [
        ...(analysis.warnings || []),
        ...(analysis.placeholders || []).map((p) => `placeholder: ${typeof p === 'string' ? p : JSON.stringify(p)}`),
        ...v2.warnings,
      ];
      const present = analysis.present ?? analysis.summary?.present ?? (analysis.items || []).filter((i) => i.present).length;
      const total = analysis.total ?? analysis.summary?.total ?? (analysis.items || []).length;
      const out = {
        present,
        total,
        coverage: total > 0 ? Number((present / total).toFixed(4)) : 0,
        core_missing: analysis.coreMissing || analysis.missingCore || (analysis.items || []).filter((i) => i.core && !i.present).map((i) => i.id || i.label),
        warnings,
        pii_clean: v2.piiClean,
        analysis,
      };
      if (args?.include_sarif) {
        out.sarif = renderSarif(analysis, undefined, undefined, VERSION, undefined);
      }
      return out;
    }),

    mk('audit_grant_budget_and_crosscheck', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let budgetReq = args?.budget;
      if (!budgetReq && typeof args?.budget_text === 'string') {
        budgetReq = parseBudgetText(args.budget_text);
      }
      if (!budgetReq) throw new Error('Provide budget object or budget_text.');
      const budgetResult = checkBudget(budgetReq);
      let materials = null;
      if (typeof args?.pack_dir === 'string') {
        const absDir = sandbox.resolve(args.pack_dir, { mustExist: true });
        materials = await scanMaterials(absDir, { hashFiles: args.hash_files !== false });
      }
      let crosschecks = [];
      if (typeof args?.proposal_text === 'string') {
        crosschecks = crossCheck(args.proposal_text, budgetResult, materials || undefined);
      }
      return {
        budget_result: budgetResult,
        crosschecks,
        ...(materials ? { materials } : {}),
      };
    }),

    mk('generate_grant_eligibility_questionnaire', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const policy = args?.policy ? parseEligibilityPolicy(args.policy) : undefined;
      const res = eligibilityQuestions(policy, args?.facts || {});
      const questions = res.questions || res;
      const unanswered = Array.isArray(questions)
        ? questions.filter((q) => q.required !== false && (q.answer === undefined || q.answer === null || q.answer === '')).length
        : (res.unansweredRequired ?? 0);
      return { questions, unanswered_required: unanswered, raw: res };
    }),
  ];
}
