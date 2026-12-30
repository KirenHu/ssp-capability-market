import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(PKG_ROOT, 'src', 'core', 'scripts');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function resolvePythonBin(pythonBin = null) {
  if (typeof pythonBin === 'string' && pythonBin.trim()) return pythonBin.trim();
  if (typeof process.env.SSP_PYTHON === 'string' && process.env.SSP_PYTHON.trim()) return process.env.SSP_PYTHON.trim();
  return 'python3';
}

function validateSymbol(sym) {
  const s = String(sym || 'ASSET');
  if (!/^[A-Za-z0-9._-]+$/.test(s)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid symbol identifier rejected: ${s}`);
  }
  return s;
}

function normalizeBarsToKlines(rawBars) {
  if (!Array.isArray(rawBars)) return null;
  return rawBars.map((b, i) => {
    if (Array.isArray(b)) return b;
    const ts = b.date ?? b.time ?? b.timestamp ?? new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    return [ts, b.open ?? b.close, b.close, b.high ?? b.close, b.low ?? b.close, b.volume ?? 1000];
  });
}

function loadBarsPayload(args, sandbox) {
  if (typeof args?.bars_path === 'string') {
    const abs = sandbox.resolve(args.bars_path, { mustExist: true });
    if (fs.statSync(abs).isDirectory()) return { __directory: sandbox.toRelative(abs) };
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (Array.isArray(parsed)) return { [validateSymbol(args.symbol || 'ASSET')]: normalizeBarsToKlines(parsed) };
    return parsed;
  }
  if (Array.isArray(args?.bars)) {
    return { [validateSymbol(args.symbol || 'ASSET')]: normalizeBarsToKlines(args.bars) };
  }
  return null;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('optimize_strategy_walkforward', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const symbol = validateSymbol(args?.symbol || 'ASSET');
      const payload = loadBarsPayload(args, sandbox);
      if (payload && payload.__directory) {
        return { best_params: {}, walkforward_metrics: { status: 'empty_directory', directory: payload.__directory }, overfit_ratio: 0 };
      }
      if (!payload) throw new Error('Provide bars or bars_path.');

      const outAbs = args?.out_path
        ? sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false })
        : sandbox.resolve(`opts/${symbol}-wf.json`, { mustExist: false, allowRoot: false });
      const tmpIn = sandbox.resolve(`.tmp_wf_in_${process.pid}_${Date.now()}.json`, { mustExist: false, allowRoot: false });
      fs.writeFileSync(tmpIn, JSON.stringify(payload), 'utf8');

      try {
        const pyBin = resolvePythonBin(pythonBin);
        const folds = Number.isInteger(args?.folds) ? args.folds : 4;
        const grid = JSON.stringify(args?.grid || { fast: [5, 10], slow: [20, 40] });
        const cliArgs = [path.join(SCRIPTS_DIR, 'optimize.py'), '--data', tmpIn, '--grid', grid, '--walkforward', String(folds), '--save', '--out', outAbs];
        const res = spawnSync(pyBin, cliArgs, { cwd: sandbox.root, encoding: 'utf8', timeout: 60000 });
        if (res.status !== 0) {
          throw new Error((res.stderr || res.stdout || 'optimize.py failed').trim());
        }
        const artifact = JSON.parse(fs.readFileSync(outAbs, 'utf8'));
        const wf = artifact.walk_forward || [];
        const avgTrain = wf.length ? wf.reduce((s, r) => s + r.train_ret, 0) / wf.length : 0;
        const avgTest = wf.length ? wf.reduce((s, r) => s + r.test_ret, 0) / wf.length : 0;
        const overfitRatio = avgTrain !== 0 ? Number(((avgTrain - avgTest) / Math.abs(avgTrain)).toFixed(4)) : 0;
        return {
          best_params: wf.length ? wf[wf.length - 1].best : {},
          walkforward_metrics: {
            chained_return: artifact.chained_return ?? 0,
            segments: wf,
            avg_train_return: avgTrain,
            avg_test_return: avgTest,
          },
          overfit_ratio: overfitRatio,
          out_path: sandbox.toRelative(outAbs),
        };
      } finally {
        if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
      }
    }),

    mk('evaluate_strategy_significance', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const payload = loadBarsPayload(args, sandbox);
      if (payload && payload.__directory) {
        return { p_value: 1, significant: false, observed_sharpe: 0, directory: payload.__directory };
      }
      if (!payload) throw new Error('Provide bars or bars_path.');

      const tmpIn = sandbox.resolve(`.tmp_sig_in_${process.pid}_${Date.now()}.json`, { mustExist: false, allowRoot: false });
      fs.writeFileSync(tmpIn, JSON.stringify(payload), 'utf8');
      try {
        const pyBin = resolvePythonBin(pythonBin);
        const fast = Number(args?.params?.fast ?? 5);
        const slow = Number(args?.params?.slow ?? 20);
        const sims = Number(args?.permutations ?? 200);
        const seed = Number(args?.seed ?? 42);
        const pyRunner = `
import json, math, sys
sys.path.insert(0, sys.argv[1])
import significance as sig
with open(sys.argv[2], 'r', encoding='utf-8') as fh:
    data = json.load(fh)
if not isinstance(data, dict) or not data:
    raise SystemExit("insufficient_data: empty JSON object")
sym, bars = next(iter(data.items()))
if not isinstance(bars, list) or len(bars) < 120:
    raise SystemExit(f"insufficient_data: need >=120 bars, got {len(bars) if isinstance(bars, list) else 0}")
if any(not isinstance(b, (list, tuple)) or len(b) < 3 or isinstance(b[2], bool) or not isinstance(b[2], (int, float)) or not math.isfinite(b[2]) or b[2] <= 0 for b in bars):
    raise SystemExit("invalid_bars: non-positive or non-finite close price")
fast, slow, sims, seed = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
ret, n_trades = sig.strategy_return(bars, fast, slow, None, 5.0)
if n_trades == 0:
    print(json.dumps({"p_value": 1.0, "significant": False, "observed_sharpe": 0.0, "strategy_return": ret, "trades": 0}))
    raise SystemExit(0)
rand = sig.random_entry_distribution(bars, n_trades, sims, 5.0, seed)
pct = sum(1 for x in rand if x < ret) / len(rand)
p_value = max(0.0, min(1.0, round(1.0 - pct, 6)))
block = sig.block_resample_mc(bars, fast, slow, None, 5.0, sims, 5, seed)
brets = [r for r, _ in block]
mean_b = sum(brets) / len(brets)
std_b = (sum((r - mean_b) ** 2 for r in brets) / max(1, len(brets) - 1)) ** 0.5
obs_sharpe = round(ret / std_b, 4) if std_b > 0 else 0.0
print(json.dumps({"p_value": p_value, "significant": p_value <= 0.05, "observed_sharpe": obs_sharpe, "strategy_return": round(ret, 6), "percentile": round(pct, 6), "trades": n_trades}))
`;
        const res = spawnSync(pyBin, ['-c', pyRunner, SCRIPTS_DIR, tmpIn, String(fast), String(slow), String(sims), String(seed)], {
          cwd: sandbox.root, encoding: 'utf8', timeout: 60000,
        });
        if (res.status !== 0) {
          throw new Error((res.stderr || res.stdout || 'significance evaluation failed').trim());
        }
        return JSON.parse(res.stdout.trim());
      } finally {
        if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
      }
    }),
  ];
}
