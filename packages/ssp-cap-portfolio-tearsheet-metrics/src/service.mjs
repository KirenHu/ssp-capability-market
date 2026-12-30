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
  const s = String(sym || 'PORTFOLIO');
  if (!/^[A-Za-z0-9._-]+$/.test(s)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid symbol identifier rejected: ${s}`);
  }
  return s;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('compute_portfolio_tearsheet', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const symbol = validateSymbol(args?.symbol || 'PORTFOLIO');
      const label = args?.label ?? symbol;
      let returns = args?.returns;
      let returnsFile = null;
      if (!Array.isArray(returns) && typeof args?.returns_path === 'string') {
        const abs = sandbox.resolve(args.returns_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { metrics: { periods: 0, status: 'empty_directory' }, directory: sandbox.toRelative(abs) };
        }
        returnsFile = abs;
      }
      if (!Array.isArray(returns) && !returnsFile) {
        throw new Error('Provide returns array or returns_path.');
      }

      let htmlOutAbs = null;
      if (args?.save_html_path) {
        htmlOutAbs = sandbox.resolve(args.save_html_path, { mustExist: false, allowRoot: false });
      }
      const pyBin = resolvePythonBin(pythonBin);
      const ppy = Number(args?.periods_per_year ?? 252);
      const rf = Number(args?.risk_free_rate ?? 0);
      const payload = {
        returns: returns || null,
        returns_file: returnsFile,
        benchmark_returns: Array.isArray(args?.benchmark_returns) ? args.benchmark_returns : null,
        symbol,
        label,
        ppy,
        rf,
        html_out: htmlOutAbs,
        save_reports: Boolean(args?.save_reports),
      };
      const pyCode = `
import datetime as dt, html as html_mod, json, math, os, sys
sys.path.insert(0, sys.argv[1])
import tearsheet as ts
cfg = json.loads(sys.stdin.read())
if cfg["returns"] is not None:
    rets = [float(x) for x in cfg["returns"]]
    dates = [(dt.date(2025, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(len(rets))]
else:
    rows = ts.load_series(cfg["returns_file"])
    rets = [float(r["ret"]) for r in rows]
    dates = [str(r.get("date", i)) for i, r in enumerate(rows)]
if any(not math.isfinite(r) for r in rets):
    raise SystemExit("invalid_returns: non-finite value detected")
rf_per = cfg["rf"] / max(1, cfg["ppy"])
adj_rets = [r - rf_per for r in rets]
m = ts.metrics(rets, cfg["ppy"], cfg["label"])
if cfg["rf"] != 0 and m.get("vol_annualized", 0) > 0:
    m["sharpe"] = (sum(adj_rets) / len(adj_rets)) / (m["vol_annualized"] / math.sqrt(cfg["ppy"])) * math.sqrt(cfg["ppy"])
dds = m.pop("_dd_series")
eq = m.pop("equity_curve")
rel = None
if cfg["benchmark_returns"]:
    rel = ts.relative_metrics(rets, [float(x) for x in cfg["benchmark_returns"]], cfg["ppy"])
html_written = None
if cfg["html_out"] or cfg["save_reports"]:
    target_html = cfg["html_out"] or os.path.join("reports", f"{cfg['symbol']}-buyhold-{dt.date.today()}.html")
    os.makedirs(os.path.dirname(os.path.abspath(target_html)), exist_ok=True)
    safe_label = html_mod.escape(str(cfg["label"]))
    rows_txt = ts.render_rows(m)
    html_doc = (
        "<!doctype html><meta charset=utf-8><body>"
        f"<h3>Tearsheet · {safe_label}</h3>"
        + ts.svg_equity(eq, dates, safe_label)
        + ts.svg_drawdown(dds, dates)
        + "<pre>" + "\\n".join(f"{html_mod.escape(str(k)):>20}: {html_mod.escape(str(v))}" for k, v in rows_txt) + "</pre>"
        + "</body>"
    )
    with open(target_html, "w", encoding="utf-8") as fh:
        fh.write(html_doc)
    html_written = target_html
    if cfg["save_reports"]:
        jpath = os.path.join("reports", f"{cfg['symbol']}-buyhold-{dt.date.today()}.json")
        os.makedirs(os.path.dirname(os.path.abspath(jpath)), exist_ok=True)
        with open(jpath, "w", encoding="utf-8") as jfh:
            json.dump({"label": cfg["label"], "metrics": m}, jfh, ensure_ascii=False, indent=2)
out = {"metrics": m}
if rel is not None:
    out["relative"] = rel
if html_written:
    out["html_path"] = html_written
print(json.dumps(out, ensure_ascii=False))
`;
      const res = spawnSync(pyBin, ['-c', pyCode, SCRIPTS_DIR], {
        cwd: sandbox.root, input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000,
      });
      if (res.status !== 0) {
        throw new Error((res.stderr || res.stdout || 'tearsheet computation failed').trim());
      }
      const parsed = JSON.parse(res.stdout.trim());
      if (parsed.html_path) parsed.html_path = sandbox.toRelative(path.resolve(sandbox.root, parsed.html_path));
      return parsed;
    }),

    mk('compare_portfolio_vs_benchmark', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!Array.isArray(args?.returns) || !Array.isArray(args?.benchmark_returns)) {
        throw new Error('returns and benchmark_returns arrays are required.');
      }
      const pyBin = resolvePythonBin(pythonBin);
      const ppy = Number(args?.periods_per_year ?? 252);
      const pyCode = `
import json, math, sys
sys.path.insert(0, sys.argv[1])
import tearsheet as ts
cfg = json.loads(sys.stdin.read())
rets = [float(x) for x in cfg["returns"]]
brets = [float(x) for x in cfg["benchmark_returns"]]
n = min(len(rets), len(brets))
if n < 2:
    raise SystemExit("need at least 2 observations")
rets, brets = rets[:n], brets[:n]
rel = ts.relative_metrics(rets, brets, cfg["ppy"])
ex = [r - b for r, b in zip(rets, brets)]
mean_ex = sum(ex) / n
te = (sum((e - mean_ex) ** 2 for e in ex) / (n - 1)) ** 0.5
ir = (mean_ex / te * math.sqrt(cfg["ppy"])) if te > 0 else 0.0
print(json.dumps({
    "alpha": rel.get("alpha_annualized", 0.0),
    "beta": rel.get("beta_period_based", 0.0),
    "information_ratio": ir,
    "tracking_error": te * math.sqrt(cfg["ppy"]),
    "excess_return": rel.get("excess_total", 0.0),
}))
`;
      const res = spawnSync(pyBin, ['-c', pyCode, SCRIPTS_DIR], {
        cwd: sandbox.root, input: JSON.stringify({ returns: args.returns, benchmark_returns: args.benchmark_returns, ppy }), encoding: 'utf8', timeout: 30000,
      });
      if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'benchmark comparison failed').trim());
      return JSON.parse(res.stdout.trim());
    }),
  ];
}
