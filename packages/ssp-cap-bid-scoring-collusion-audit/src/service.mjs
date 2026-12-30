import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMaterial, loadRulesetFile, runCheck, buildView, screenTenderCollusionSignals, name as ENGINE_NAME } from './core/lib/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const BUNDLED_RULES = path.join(__dirname, 'core', 'rules', 'tender-matrix.yaml');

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
    mk('audit_bid_scoring_matrix', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);

      let text = typeof input.material_text === 'string' ? input.material_text : '';
      let target = '(inline-material)';
      if (!text.trim() && typeof input.material_path === 'string' && input.material_path.trim()) {
        const abs = sandbox.resolve(input.material_path, { mustExist: true, allowRoot: true });
        sandbox.assertNoSymlinkEscape(abs);
        if (fs.statSync(abs).isDirectory()) {
          return { ok: true, empty: true, issueCount: 0, skippedCount: 0, issues: [] };
        }
        text = fs.readFileSync(abs, 'utf8');
        target = sandbox.toRelative(abs);
      }
      if (!text.trim()) {
        return { ok: true, empty: true, issueCount: 0, skippedCount: 0, issues: [] };
      }

      const ruleset = await loadRulesetFile(BUNDLED_RULES);
      const parsed = parseMaterial(text, target);
      const report = runCheck(parsed, ruleset, {
        plugin: ENGINE_NAME,
        checkedAt: new Date().toISOString(),
        disabledRules: [],
        onlyRules: [],
      });
      const view = buildView(report);

      // Additional explicit check for criterion weight sum != 100% when weight/maxScoreTotal is present
      const weightFindings = [];
      let obj = null;
      try { obj = JSON.parse(text); } catch {}
      if (obj && Array.isArray(obj.rows)) {
        const weights = obj.rows
          .map((r) => Number(String(r['权重'] ?? r.weight ?? r['分值'] ?? r.maxScore ?? '').replace(/%$/, '').trim()))
          .filter((n) => Number.isFinite(n));
        if (weights.length === obj.rows.length && weights.length > 0 && (obj.expectedWeightSum !== undefined || obj.rows.some((r) => r['权重'] !== undefined || r.weight !== undefined || String(r['分值'] ?? '').includes('%')))) {
          const expected = Number(obj.expectedWeightSum ?? 100);
          const sum = Math.round(weights.reduce((a, b) => a + b, 0) * 1000) / 1000;
          if (Math.abs(sum - expected) > 1e-6) {
            weightFindings.push({
              ruleId: 'TM-WEIGHT-SUM',
              severity: 'error',
              message: `Scoring criterion weights sum to ${sum}, expected ${expected}`,
            });
          }
        }
      }

      return {
        ok: true,
        ...view,
        report,
        weight_findings: weightFindings,
        total_issues: view.issueCount + weightFindings.length,
      };
    }),

    mk('screen_bid_collusion_signals', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const res = screenTenderCollusionSignals(input.bids || [], {
        clusterThresholdPct: input.cluster_threshold_pct,
      });
      return { ok: true, signal_count: res.signals.length, ...res };
    }),
  ];
}
