import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TIMEFRAME_MS, tradeReturn, parseArtifact } from './core/lib/artifact.js';
import { validateFills } from './core/lib/checks/fill-validation.js';
import { effectiveTrades } from './core/lib/checks/independence.js';
import { lintSource } from './core/lib/checks/lookahead-lint.js';
import { randomBaseline } from './core/lib/checks/random-baseline.js';
import { samplePower } from './core/lib/checks/sample-power.js';
import {
  lintCheck, fillCheck, independenceCheck, baselineCheck, fillModelCheck,
  powerCheck, plausibilityCheck, costsCheck, assembleReport, renderReport,
} from './core/lib/report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function normalizeBar(b) {
  const time = b.time ?? (typeof b.timestamp === 'number' ? new Date(b.timestamp > 1e11 ? b.timestamp : b.timestamp * 1000).toISOString() : String(b.timestamp ?? ''));
  return { time, open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), volume: Number(b.volume ?? 0) };
}

function normalizeArtifactInput(raw) {
  const trades = Array.isArray(raw.trades) ? raw.trades.map((t) => ({
    entryTime: t.entryTime ?? t.entry_time ?? (typeof t.timestamp === 'number' ? new Date(t.timestamp > 1e11 ? t.timestamp : t.timestamp * 1000).toISOString() : String(t.timestamp ?? '')),
    exitTime: t.exitTime ?? t.exit_time ?? t.entryTime ?? (typeof t.timestamp === 'number' ? new Date(t.timestamp > 1e11 ? t.timestamp : t.timestamp * 1000).toISOString() : String(t.timestamp ?? '')),
    side: t.side || 'long',
    entryPrice: Number(t.entryPrice ?? t.price),
    exitPrice: Number(t.exitPrice ?? t.price),
  })) : [];
  return {
    version: raw.version ?? 1,
    symbol: raw.symbol || raw.strategy || 'STRATEGY',
    timeframe: raw.timeframe && TIMEFRAME_MS[raw.timeframe] ? raw.timeframe : '1d',
    trades,
    costs: raw.costs === null ? undefined : raw.costs,
    strategy_source: raw.strategy_source,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('audit_backtest_integrity', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let rawArtifact = args?.artifact;
      if (!rawArtifact && typeof args?.artifact_path === 'string') {
        const abs = sandbox.resolve(args.artifact_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { verdict: 'NO_DATA', checks: {}, report_markdown: '# No artifact file specified.' };
        }
        rawArtifact = JSON.parse(fs.readFileSync(abs, 'utf8'));
      }
      if (!rawArtifact || typeof rawArtifact !== 'object') throw new Error('artifact or artifact_path is required.');

      let rawBars = args?.bars;
      if (!rawBars && typeof args?.bars_path === 'string') {
        const abs = sandbox.resolve(args.bars_path, { mustExist: true, allowRoot: false });
        rawBars = JSON.parse(fs.readFileSync(abs, 'utf8'));
      }
      const bars = Array.isArray(rawBars) ? rawBars.map(normalizeBar) : [];
      const norm = normalizeArtifactInput(rawArtifact);
      if (norm.trades.length > 0) parseArtifact(norm);

      const durationMs = TIMEFRAME_MS[norm.timeframe];
      const barTimes = bars.map((b) => Date.parse(b.time));
      const fillRes = validateFills(norm.trades, bars, { durationMs });
      const indepRes = effectiveTrades(norm.trades, barTimes, durationMs);
      const baseRes = randomBaseline(indepRes.kept, bars, { simulations: 200, seed: 42 });
      const powerRes = samplePower(indepRes.kept.map((w) => tradeReturn(w.trade)));
      const lintFindings = typeof norm.strategy_source === 'string' ? lintSource('strategy.py', norm.strategy_source) : [];

      const checkList = [
        lintCheck(lintFindings, typeof norm.strategy_source === 'string' ? 1 : 0),
        fillCheck(fillRes),
        independenceCheck(indepRes),
        baselineCheck(baseRes),
        fillModelCheck(baseRes),
        powerCheck(powerRes),
        plausibilityCheck(powerRes),
        costsCheck(norm),
      ];
      const report = assembleReport(norm, checkList, 'offline');
      const md = renderReport(report);
      const checksMap = Object.fromEntries(checkList.map((c) => [c.id, c]));
      return {
        verdict: report.verdict,
        checks: checksMap,
        report_markdown: md,
        fill_validation: fillRes,
      };
    }),

    mk('lint_strategy_lookahead', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let source = args?.source_code;
      let file = 'inline.py';
      if (!source && typeof args?.source_path === 'string') {
        const abs = sandbox.resolve(args.source_path, { mustExist: true, allowRoot: false });
        source = fs.readFileSync(abs, 'utf8');
        file = sandbox.toRelative(abs);
      }
      if (typeof source !== 'string') throw new Error('source_code or source_path is required.');
      const findings = lintSource(file, source);
      return { passed: findings.length === 0, findings };
    }),
  ];
}
