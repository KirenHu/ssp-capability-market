import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { WorkbenchService } from './core/lib/api/service.js';
import { readLines } from './core/lib/api/lines.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactCreds(text, ...secrets) {
  let out = String(text ?? '');
  for (const sec of secrets) {
    if (sec && sec.length >= 4) out = out.split(sec).join('***REDACTED***');
  }
  return out;
}

function validateOjUrl(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    const err = new Error(`Invalid oj_base_url: ${raw}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  const isLoop = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoop)) {
    const err = new Error(`Rejected unsafe oj_base_url protocol: ${u.protocol}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'algo_problem_judge_ops',
      description: map.algo_problem_judge_ops.description,
      inputSchema: map.algo_problem_judge_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        for (const k of ['path', 'workspace_dir']) {
          if (typeof input[k] === 'string' && input[k].length > 0) {
            sandbox.resolve(input[k], { mustExist: false, allowRoot: true });
          }
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { aho_home: 'aho-home', workspace_dir: 'workspace', headless: true },
          };
        }

        if (['panel', 'desktop', 'open_desktop', 'update', 'self_update'].includes(action)) {
          const err = new Error(`Action '${action}' is permanently disabled in headless container mode (no GUI/browser/self-updater).`);
          err.code = 'E_UNSUPPORTED_HEADLESS';
          throw err;
        }

        const ahoHome = sandbox.resolve('aho-home', { mustExist: false, allowRoot: false });
        const wsRel = input.workspace_dir || 'workspace';
        const wsDir = sandbox.resolve(wsRel, { mustExist: false, allowRoot: true });
        fs.mkdirSync(ahoHome, { recursive: true });
        fs.mkdirSync(wsDir, { recursive: true });

        process.env.AHO_HOME = ahoHome;
        process.env.AHO_ROOT = wsDir;
        process.env.SSP_DATA_DIR = dataDir;

        const pyExe = ctx.pythonBin || process.env.SSP_PYTHON || 'python3';
        const wb = new WorkbenchService({
          rootDir: wsDir,
          homeDir: ahoHome,
          python: pyExe,
          host: 'ssp',
        });

        if (action === 'status') {
          const st = await wb.state();
          return {
            ok: true,
            action,
            data: {
              root_rel: path.relative(dataDir, wsDir) || '.',
              home_rel: path.relative(dataDir, ahoHome),
              version: st.version,
              problem_count: Array.isArray(st.problems) ? st.problems.length : 0,
              problems: st.problems || [],
              headless_updater_disabled: st.update?.disabled === true,
            },
          };
        }

        if (action === 'doctor') {
          const pyCheck = spawnSync(pyExe, ['-c', 'import json, sys; print(json.dumps({"python": sys.version.split()[0]}))'], {
            encoding: 'utf8',
            env: { ...process.env, HOME: dataDir, AHO_HOME: ahoHome, AHO_ROOT: wsDir },
          });
          const pyInfo = pyCheck.status === 0 ? JSON.parse(pyCheck.stdout.trim()) : { error: pyCheck.stderr };
          const linesRaw = fs.readFileSync(path.join(__dirname, 'core', 'lines.json'), 'utf8');
          const linesData = readLines(linesRaw);
          return {
            ok: true,
            action,
            data: {
              ok: pyCheck.status === 0,
              python: pyInfo,
              lines_loaded: Array.isArray(linesData?.sources) ? linesData.sources.length : Object.keys(linesData || {}).length,
              sandbox_home_rel: path.relative(dataDir, ahoHome),
              sandbox_workspace_rel: path.relative(dataDir, wsDir) || '.',
            },
          };
        }

        if (action === 'list_environments') {
          const st = await wb.state();
          return { ok: true, action, data: { environments: st.environments || [] } };
        }

        if (action === 'check_problem') {
          const pid = String(input.problem_id || '').trim();
          if (!pid) {
            const err = new Error('problem_id is required for check_problem');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const probDir = sandbox.resolve(path.join(wsRel, pid), { mustExist: true, allowRoot: false });
          const specPath = path.join(probDir, 'spec.json');
          if (!fs.existsSync(specPath)) {
            return {
              ok: false,
              action,
              data: { problem_id: pid, valid: false, errors: ['Missing spec.json inside problem directory'] },
            };
          }
          let spec;
          try {
            spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
          } catch (e) {
            return {
              ok: false,
              action,
              data: { problem_id: pid, valid: false, errors: [`Malformed spec.json: ${e.message}`] },
            };
          }
          // Run Python stdlib spec + sample validator
          const pyRes = spawnSync(
            pyExe,
            [
              '-c',
              `import json, os, sys
pdir = sys.argv[1]
spec = json.load(open(os.path.join(pdir, "spec.json"), encoding="utf-8"))
errs = []
if not isinstance(spec, dict) or not spec.get("title"):
    errs.append("spec.json missing required 'title'")
sample_dir = os.path.join(pdir, "sample")
samples = sorted(f for f in os.listdir(sample_dir) if f.endswith(".in")) if os.path.isdir(sample_dir) else []
for s in samples:
    out_f = s[:-3] + ".out"
    if not os.path.isfile(os.path.join(sample_dir, out_f)):
        errs.append(f"Missing paired sample output {out_f}")
print(json.dumps({"valid": len(errs) == 0, "title": spec.get("title"), "sample_count": len(samples), "errors": errs}, ensure_ascii=False))`,
              probDir,
            ],
            { encoding: 'utf8', env: { ...process.env, HOME: dataDir, AHO_HOME: ahoHome, AHO_ROOT: wsDir } }
          );
          if (pyRes.status !== 0) {
            throw new Error(`Python check_problem failed: ${pyRes.stderr || pyRes.stdout}`);
          }
          const report = JSON.parse(pyRes.stdout.trim());
          return { ok: report.valid, action, data: { problem_id: pid, ...report } };
        }

        if (action === 'judge_sync') {
          const ojBase = validateOjUrl(input.oj_base_url || process.env.OJ_BASE_URL || '');
          const token = String(input.oj_token || process.env.OJ_TOKEN || '').trim();
          const resp = await fetch(`${ojBase}/api/v4/contests`, {
            headers: {
              Accept: 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            signal: AbortSignal.timeout(10000),
          });
          const bodyText = await resp.text();
          if (!resp.ok) {
            const err = new Error(redactCreds(`OJ API HTTP ${resp.status}: ${bodyText.slice(0, 300)}`, token));
            err.code = resp.status === 401 ? 'E_OJ_UNAUTHORIZED' : 'E_OJ_HTTP_ERROR';
            err.status = resp.status;
            throw err;
          }
          const contests = JSON.parse(bodyText);
          const pi = sanitizeUntrustedText(bodyText);
          return {
            ok: true,
            action,
            data: { oj_base_url: ojBase, contests },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
