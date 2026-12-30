/**
 * SSP Service Adapter for ssp-cap-meta-analysis-statistics
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convert, seFromCi } from './core/effects.js';
import { pool } from './core/pool.js';
import { forestData, renderPoolMarkdown } from './core/report.js';
import { buildForestPlotSpecAndRScript } from './core/v2-forest-spec-export.js';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const CONVERSION_MAP = {
  'rr-to-logrr': 'rr-to-logr',
  'means-to-smd': 'smd-from-means',
  'se-from-ci': 'ci-to-se',
};

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('pool_meta_analysis', async (args, { sandbox }) => {
      let studies = args?.studies;
      if (args?.input_path) {
        const resolved = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(resolved).isDirectory()) {
          const files = fs.readdirSync(resolved).filter((f) => f.endsWith('.json'));
          if (files.length === 0) {
            return { k: 0, fixed: null, random: null, heterogeneity: null, forest: null, note: 'No study JSON files found in directory.' };
          }
          const raw = JSON.parse(fs.readFileSync(path.join(resolved, files[0]), 'utf8'));
          studies = Array.isArray(raw) ? raw : raw.studies;
        } else {
          const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
          studies = Array.isArray(raw) ? raw : raw.studies;
        }
      }
      if (!Array.isArray(studies)) {
        throw new Error('Missing required studies array or input_path.');
      }

      const injectionFlags = [];
      for (const s of studies) {
        if (s && typeof s.label === 'string') {
          const san = sanitizeUntrustedText(s.label, { field: 'study.label' });
          if (san.flagged) injectionFlags.push(...san.flags);
        }
      }

      const model = args?.model || 'both';
      const level = args?.level === undefined ? 0.95 : Number(args.level);
      const measure = args?.measure || 'effect';
      const pooled = pool(studies, { model, level });
      const forest = forestData(pooled, { measure });
      const markdown = renderPoolMarkdown(pooled, { measure });

      let rScript;
      let forestSpec;
      if (args?.export_r_script) {
        const built = buildForestPlotSpecAndRScript({
          measure,
          model: model === 'fixed' ? 'fixed' : 'random',
          studies: pooled.studies.map((s) => ({ study: s.label, effect: s.effect, se: s.se })),
        });
        rScript = built.rScript;
        forestSpec = built.spec;
      }

      let outRel;
      if (args?.out_path) {
        const dst = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const body = rScript && /\.r$/i.test(dst) ? rScript + '\n' : /\.md$/i.test(dst) ? markdown : JSON.stringify({ pooled, forest, forestSpec }, null, 2) + '\n';
        fs.writeFileSync(dst, body, 'utf8');
        outRel = sandbox.toRelative(dst);
      }

      return {
        k: pooled.k,
        fixed: pooled.fixed || null,
        random: pooled.random || null,
        heterogeneity: {
          Q: pooled.Q,
          df: pooled.df,
          pQ: pooled.pQ,
          I2: pooled.I2,
          tau2: pooled.tau2,
        },
        egger: pooled.egger || null,
        warnings: pooled.warnings || [],
        forest,
        markdown,
        r_script: rScript,
        out_path: outRel,
        prompt_injection_flags: injectionFlags,
      };
    }),

    mk('convert_effect_size', async (args) => {
      const conv = CONVERSION_MAP[args.conversion] || args.conversion;
      if (conv === 'ci-to-se') {
        const se = seFromCi(Number(args.ci_low), Number(args.ci_high), args.level ?? 0.95);
        return { conversion: args.conversion, value: se, se, formula: '(ci_high - ci_low) / (2 * z)', notes: [] };
      }
      const req = {
        conversion: conv,
        value: args.value,
        low: args.ci_low,
        high: args.ci_high,
        level: args.level,
        mean1: args.m1,
        sd1: args.sd1,
        n1: args.n1,
        mean2: args.m2,
        sd2: args.sd2,
        n2: args.n2,
      };
      return convert(req);
    }),
  ];
}
