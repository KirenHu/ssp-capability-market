import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const PARSE_DIR = path.join(PKG_ROOT, 'src', 'core', 'cli');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function resolvePythonBin(pythonBin = null) {
  if (typeof pythonBin === 'string' && pythonBin.trim()) return pythonBin.trim();
  if (typeof process.env.SSP_PYTHON === 'string' && process.env.SSP_PYTHON.trim()) return process.env.SSP_PYTHON.trim();
  return 'python3';
}

function parsePngPaths(absPaths, { outCsvAbs = null, includeRawGraph = false, pythonBin = null, cwd }) {
  const pyBin = resolvePythonBin(pythonBin);
  const pyScript = `
import csv, json, sys, types
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import comfy_png_parse as cp
cfg = json.loads(sys.stdin.read())
args = types.SimpleNamespace(full=True, text_chars=10000, no_text=False, quiet=True)
files = list(cp.iter_pngs(cfg["paths"]))
records = []
for f in files:
    try:
        rec = cp.record_for_file(f, args)
        clean = {k: v for k, v in rec.items() if not k.startswith("_")}
        if not cfg["include_raw_graph"]:
            clean.pop("workflow", None)
        records.append(clean)
    except Exception as exc:
        records.append({"file": str(f), "name": f.name, "error": f"{type(exc).__name__}: {exc}"})
if cfg["out_csv"]:
    out_p = Path(cfg["out_csv"])
    out_p.parent.mkdir(parents=True, exist_ok=True)
    with open(out_p, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.DictWriter(fh, fieldnames=cp.CSV_FIELDS)
        w.writeheader()
        for r in records:
            w.writerow(cp.to_csv_row(r))
print(json.dumps({"count": len(records), "items": records}, ensure_ascii=False))
`;
  const res = spawnSync(pyBin, ['-c', pyScript, PARSE_DIR], {
    cwd,
    input: JSON.stringify({ paths: absPaths, out_csv: outCsvAbs, include_raw_graph: includeRawGraph }),
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'comfy_png_parse failed').trim());
  return JSON.parse(res.stdout.trim());
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('inspect_comfy_png_workflow', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const resolved = [];
      if (typeof args?.dir_path === 'string') {
        resolved.push(sandbox.resolve(args.dir_path, { mustExist: true }));
      }
      if (Array.isArray(args?.png_paths)) {
        for (const p of args.png_paths) {
          resolved.push(sandbox.resolve(p, { mustExist: true }));
        }
      }
      let outCsvAbs = null;
      if (typeof args?.out_csv_path === 'string' && args.out_csv_path.trim()) {
        outCsvAbs = sandbox.resolve(args.out_csv_path, { mustExist: false, allowRoot: false });
      }
      if (resolved.length === 0) {
        return { count: 0, items: [] };
      }
      const parsed = parsePngPaths(resolved, { outCsvAbs, includeRawGraph: Boolean(args?.include_raw_graph), pythonBin, cwd: sandbox.root });
      return {
        ...parsed,
        ...(outCsvAbs ? { out_csv_path: sandbox.toRelative(outCsvAbs) } : {}),
      };
    }),

    mk('audit_aigc_lora_inventory', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.dir_path !== 'string') throw new Error('dir_path is required.');
      const absDir = sandbox.resolve(args.dir_path, { mustExist: true });
      const parsed = parsePngPaths([absDir], { pythonBin, cwd: sandbox.root });
      const checkpoints = new Set();
      const loras = new Map();
      const missingWorkflow = [];
      for (const item of parsed.items) {
        if (item.base_model) checkpoints.add(item.base_model);
        for (const l of item.loras || []) {
          if (l.name) loras.set(l.name, l.strength);
        }
        if (item.error || (!item.base_model && (!item.loras || item.loras.length === 0) && !item.positive)) {
          missingWorkflow.push(item.name);
        }
      }
      return {
        files_scanned: parsed.count,
        checkpoints: [...checkpoints],
        loras: [...loras.entries()].map(([name, strength]) => ({ name, strength })),
        missing_workflow_files: missingWorkflow,
      };
    }),
  ];
}
