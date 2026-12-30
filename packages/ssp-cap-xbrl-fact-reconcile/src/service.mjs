import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFacts, checkBalanceSheet, checkIncomeStatement, diffRestatement } from './core/src/core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function canonConcept(name) {
  const s = String(name || '').trim();
  const idx = s.indexOf(':');
  return (idx >= 0 ? s.slice(idx + 1) : s).toLowerCase().replace(/[\s_-]+/g, '');
}

function loadFactsInput(docArg, pathArg, sandbox) {
  if (docArg !== undefined && docArg !== null) return docArg;
  if (typeof pathArg === 'string') {
    const abs = sandbox.resolve(pathArg, { mustExist: true });
    if (fs.statSync(abs).isDirectory()) return { __directory: sandbox.toRelative(abs) };
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  throw new Error('Provide either inline facts JSON or a relative path inside --data.');
}

function collectIdentityUnitWarnings(facts, check, label) {
  const warnings = [];
  const byConcept = new Map();
  for (const f of facts) {
    if (f && f.concept) byConcept.set(f.concept, f);
  }
  const units = new Map();
  for (const [role, concept] of Object.entries(check.matched || {})) {
    if (!concept) continue;
    const fact = byConcept.get(concept);
    const u = fact?.unit ? String(fact.unit).trim() : '';
    if (u) units.set(role, u);
  }
  const distinct = [...new Set(units.values())];
  if (distinct.length > 1) {
    warnings.push({
      code: 'UNIT_MISMATCH',
      statement: label,
      units: Object.fromEntries(units),
      message: `${label} matched roles mix distinct units/currencies: ${distinct.join(', ')}`,
    });
  }
  return warnings;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('xbrl_check_identities', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const raw = loadFactsInput(args?.facts_doc, args?.facts_path, sandbox);
      if (raw && raw.__directory) {
        return { balanceSheet: { ok: false, missing: ['assets', 'liabilities', 'equity'] }, incomeStatement: { ok: false, missing: ['revenue', 'expenses', 'netIncome'] }, unitWarnings: [], directory: raw.__directory };
      }
      const parsed = parseFacts(raw);
      const tol = args?.tolerance !== undefined ? { tolerance: Number(args.tolerance) } : {};
      const bs = checkBalanceSheet(parsed, tol);
      const is = checkIncomeStatement(parsed, tol);
      const unitWarnings = [
        ...collectIdentityUnitWarnings(parsed.facts, bs, 'balance-sheet'),
        ...collectIdentityUnitWarnings(parsed.facts, is, 'income-statement'),
      ];
      return { balanceSheet: bs, incomeStatement: is, unitWarnings };
    }),

    mk('xbrl_diff_restatement', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const rawBefore = loadFactsInput(args?.before_doc, args?.before_path, sandbox);
      const rawAfter = loadFactsInput(args?.after_doc, args?.after_path, sandbox);
      const before = parseFacts(rawBefore);
      const after = parseFacts(rawAfter);
      const diff = diffRestatement(before, after);
      const bMap = new Map(before.facts.map((f) => [canonConcept(f.concept), f]));
      const unitWarnings = [];
      for (const f of after.facts) {
        const prev = bMap.get(canonConcept(f.concept));
        if (!prev) continue;
        const u1 = (prev.unit || '').trim();
        const u2 = (f.unit || '').trim();
        if (u1 && u2 && u1 !== u2) {
          unitWarnings.push({
            code: 'UNIT_CHANGED',
            concept: f.concept,
            before_unit: u1,
            after_unit: u2,
            message: `Concept ${f.concept} changed unit from ${u1} to ${u2}`,
          });
        }
      }
      return { ...diff, unitWarnings };
    }),
  ];
}
