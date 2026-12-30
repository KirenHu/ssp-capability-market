import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(PKG_ROOT, 'src', 'core', 'backend');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function resolvePythonBin(pythonBin = null) {
  if (typeof pythonBin === 'string' && pythonBin.trim()) return pythonBin.trim();
  if (typeof process.env.SSP_PYTHON === 'string' && process.env.SSP_PYTHON.trim()) return process.env.SSP_PYTHON.trim();
  return 'python3';
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('run_clinical_data_pipeline', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const useSample = Boolean(args?.use_synthetic_sample);
      let inputAbs = null;
      if (!useSample && typeof args?.input_path === 'string') {
        const abs = sandbox.resolve(args.input_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return {
            job_id: null,
            status: 'empty_directory',
            summary: { directory: sandbox.toRelative(abs), files_found: 0 },
            stages: [],
            database_path: 'medical_governed.db',
            output_files: [],
          };
        }
        inputAbs = abs;
      }
      if (!useSample && !inputAbs) {
        throw new Error('Provide input_path or set use_synthetic_sample=true.');
      }

      const pyBin = resolvePythonBin(pythonBin);
      const pyCode = `
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import pipeline as pl
cfg = json.loads(sys.stdin.read())
data = None
file_name = None
if not cfg["use_sample"]:
    p = Path(cfg["input_abs"])
    file_name = p.name
    data = p.read_bytes()
job = pl.run_job_sync(file_name, data, cfg["use_sample"], cfg["lang"], cfg["salt"])
if job.get("status") not in ("succeeded", "completed"):
    raise SystemExit(job.get("error") or f"clinical pipeline failed: status={job.get('status')}")
out_files = [a["path"] for a in job.get("artifacts", [])]
print(json.dumps({
    "job_id": job["id"],
    "status": job["status"],
    "summary": job["summary"],
    "stages": [{"key": s["key"], "status": s["status"], "records_in": s["records_in"], "records_out": s["records_out"]} for s in job["stages"]],
    "database_path": str(pl.OUTPUT_DIR / "medical_governed.db"),
    "output_files": out_files,
}, ensure_ascii=False))
`;
      const env = { ...process.env, MEDPIPE_OUTPUT_DIR: sandbox.root };
      if (args?.salt !== undefined && args?.salt !== null) env.MEDPIPE_SALT = String(args.salt);
      const res = spawnSync(pyBin, ['-c', pyCode, BACKEND_DIR], {
        cwd: sandbox.root,
        env,
        input: JSON.stringify({
          input_abs: inputAbs,
          use_sample: useSample,
          lang: args?.lang || 'zh',
          salt: args?.salt ?? null,
        }),
        encoding: 'utf8',
        timeout: 60000,
        maxBuffer: 20 * 1024 * 1024,
      });
      if (res.status !== 0) {
        throw new Error((res.stderr || res.stdout || 'clinical pipeline failed').trim());
      }
      const out = JSON.parse(res.stdout.trim());
      out.database_path = sandbox.toRelative(out.database_path);
      out.output_files = (out.output_files || []).map((f) => sandbox.toRelative(f));
      return out;
    }),

    mk('query_governed_clinical_store', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const dbPath = path.join(sandbox.root, 'medical_governed.db');
      if (!fs.existsSync(dbPath)) {
        return { total_rows: 0, jobs: [], records_preview: [] };
      }
      const pyBin = resolvePythonBin(pythonBin);
      const limit = Number(args?.limit ?? 20);
      const jobId = args?.job_id || null;
      const pyCode = `
import json, sqlite3, sys
db_path, job_id, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
conn = sqlite3.connect(db_path)
conn.row_factory = sqlite3.Row
cur = conn.cursor()
total = cur.execute("SELECT COUNT(*) FROM medical_records").fetchone()[0]
jobs = [dict(r) for r in cur.execute("SELECT job_id, COUNT(*) AS rows FROM medical_records GROUP BY job_id ORDER BY job_id DESC").fetchall()]
if job_id:
    rows = [dict(r) for r in cur.execute("SELECT * FROM medical_records WHERE job_id = ? LIMIT ?", (job_id, limit)).fetchall()]
else:
    rows = [dict(r) for r in cur.execute("SELECT * FROM medical_records LIMIT ?", (limit,)).fetchall()]
conn.close()
print(json.dumps({"total_rows": total, "jobs": jobs, "records_preview": rows}, ensure_ascii=False))
`;
      const res = spawnSync(pyBin, ['-c', pyCode, dbPath, jobId || '', String(limit)], { encoding: 'utf8', timeout: 15000 });
      if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'store query failed').trim());
      return JSON.parse(res.stdout.trim());
    }),
  ];
}
