/**
 * SSP Service Adapter for ssp-cap-credit-risk-rule-mining
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { mineRules, parseCsv, profileDataset } from './core/engine.js';
import { buildReport } from './core/report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const MAX_ROWS = 200000;
const MAX_DEPTH = 5;
const MAX_CANDIDATES = 80;

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function readCsvSandboxed(csvPath, sandbox) {
  const absPath = sandbox.resolve(csvPath, { mustExist: true, allowRoot: true });
  sandbox.assertNoSymlinkEscape(absPath);
  const st = fs.statSync(absPath);
  if (st.isDirectory()) {
    const csvFiles = fs.readdirSync(absPath).filter((f) => f.toLowerCase().endsWith('.csv')).sort();
    return { isDirectory: true, absPath, csvFiles };
  }
  const raw = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = parseCsv(raw);
  const rowCount = parsed.columns[0]?.length || 0;
  if (rowCount > MAX_ROWS) {
    throw new Error(`Dataset exceeds max row limit (${rowCount} > ${MAX_ROWS})`);
  }
  const flags = [];
  for (const h of parsed.headers) {
    const chk = sandbox.sanitizeUntrustedText(h, { field: `header:${h}` });
    if (chk.flagged) flags.push(...chk.flags);
  }
  // Sample distinct string values for prompt-injection checks (capped for O(1) overhead)
  for (let c = 0; c < parsed.headers.length; c += 1) {
    const col = parsed.columns[c];
    const seen = new Set();
    for (let r = 0; r < Math.min(col.length, 500) && seen.size < 40; r += 1) {
      const v = col[r];
      if (typeof v !== 'string' || v.length < 8 || seen.has(v)) continue;
      seen.add(v);
      const chk = sandbox.sanitizeUntrustedText(v, { field: `cell:${parsed.headers[c]}` });
      if (chk.flagged) flags.push(...chk.flags);
    }
  }
  return { isDirectory: false, absPath, raw, parsed, flags };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('profile_risk_dataset', async (args, { sandbox }) => {
      if (!args || typeof args.csv_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: csv_path');
      }
      const loaded = readCsvSandboxed(args.csv_path, sandbox);
      if (loaded.isDirectory) {
        return {
          is_directory: true,
          rows: 0,
          bad_rate: 0,
          columns: [],
          auto_excluded: [],
          quality_issues: [],
          duplicate_rows: 0,
          csv_files: loaded.csvFiles,
          prompt_injection_flags: [],
        };
      }
      if (typeof args.target_column !== 'string' || !args.target_column.trim()) {
        throw new Error('Missing required string parameter: target_column');
      }
      const prof = profileDataset(loaded.parsed, args.target_column, {
        exclude: Array.isArray(args.exclude_columns) ? args.exclude_columns : [],
      });
      return {
        rows: prof.n,
        target: prof.target,
        bad_rate: prof.y.badRate,
        bad_count: prof.y.badCount,
        good_count: prof.y.goodCount,
        columns: prof.columns,
        auto_excluded: prof.autoExcluded,
        requested_features: prof.requestedFeatures,
        duplicate_rows: prof.duplicateRows,
        quality_issues: prof.issues,
        prompt_injection_flags: loaded.flags,
      };
    }),

    mkTool('mine_credit_risk_rules', async (args, { sandbox }) => {
      if (!args || typeof args.csv_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: csv_path');
      }
      const loaded = readCsvSandboxed(args.csv_path, sandbox);
      if (loaded.isDirectory) {
        throw new Error(`csv_path must be a CSV file, got directory: ${args.csv_path}`);
      }
      if (typeof args.target_column !== 'string' || !args.target_column.trim()) {
        throw new Error('Missing required string parameter: target_column');
      }

      let outHtmlAbs = null;
      if (args.out_html_path !== undefined && args.out_html_path !== null && args.out_html_path !== '') {
        if (typeof args.out_html_path !== 'string') throw new Error('out_html_path must be a string');
        outHtmlAbs = sandbox.resolve(args.out_html_path, { mustExist: false, allowRoot: false });
      }

      const maxDepth = Math.min(MAX_DEPTH, Math.max(1, Number(args.max_depth ?? 3)));
      const minLift = Number(args.min_lift ?? 1.2);
      const minSupport = Number(args.min_support ?? 0.01);
      const hitRateBudget = Number(args.hit_rate_budget ?? 0.5);
      const maxCandidates = Math.min(MAX_CANDIDATES, Math.max(1, Number(args.max_candidates ?? 20)));
      if (!Number.isFinite(minLift) || minLift < 1) throw new Error('min_lift must be a finite number >= 1');

      const prof = profileDataset(loaded.parsed, args.target_column, {
        features: Array.isArray(args.features) ? args.features : undefined,
        exclude: Array.isArray(args.exclude) ? args.exclude : [],
      });

      // Re-parse fresh CSV arrays for mineRules to prevent in-place compression mutation overlap
      const freshDataset = parseCsv(loaded.raw);
      const mining = mineRules(freshDataset, args.target_column, prof.requestedFeatures, {
        maxRules: maxDepth,
        minLift,
        minSupport,
        hitRateBudget,
        maxCandidates,
      });

      let outRelPath;
      if (outHtmlAbs) {
        const html = buildReport({
          profile: prof,
          mining,
          meta: {
            datasetPath: sandbox.toRelative(loaded.absPath),
            title: `风控规则挖掘报告 - ${path.basename(loaded.absPath)}`,
            note: '',
            generatedAt: new Date().toISOString(),
          },
        });
        fs.mkdirSync(path.dirname(outHtmlAbs), { recursive: true });
        fs.writeFileSync(outHtmlAbs, html, 'utf8');
        outRelPath = sandbox.toRelative(outHtmlAbs);
      }

      return {
        rows: prof.n,
        bad_rate: prof.y.badRate,
        single_rules: mining.singleRules,
        optimal_or_ruleset: mining.final,
        selection: mining.selection,
        pr_curve: mining.prCurve,
        ...(outRelPath ? { out_html_path: outRelPath } : {}),
        prompt_injection_flags: loaded.flags,
      };
    }),
  ];
}
