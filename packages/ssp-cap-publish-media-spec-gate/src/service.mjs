import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const SPEC_PY = path.join(PKG_ROOT, 'src', 'core', 'scripts', 'spec.py');
const PLATFORMS_JSON = path.join(PKG_ROOT, 'src', 'core', 'references', 'platforms.json');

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
    mk('check_media_publish_spec', async (args, { sandbox, pythonBin }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const resolvedFiles = [];
      if (typeof args?.media_dir === 'string') {
        const absDir = sandbox.resolve(args.media_dir, { mustExist: true });
        if (fs.statSync(absDir).isDirectory()) {
          for (const f of fs.readdirSync(absDir)) {
            if (/\.(png|jpe?g|gif|webp|tiff?)$/i.test(f)) {
              const full = path.join(absDir, f);
              sandbox.assertNoSymlinkEscape(full);
              resolvedFiles.push(full);
            }
          }
        } else {
          resolvedFiles.push(absDir);
        }
      }
      if (Array.isArray(args?.media_paths)) {
        for (const p of args.media_paths) {
          resolvedFiles.push(sandbox.resolve(p, { mustExist: true, allowRoot: false }));
        }
      }
      if (resolvedFiles.length === 0) {
        return { platform: args?.platform || 'all', passed: true, results: [], files_scanned: 0 };
      }

      const pyBin = resolvePythonBin(pythonBin);
      const cliArgs = [SPEC_PY, '--check', '--json'];
      if (args?.platform) cliArgs.push('--target', String(args.platform));
      cliArgs.push(...resolvedFiles);
      const res = spawnSync(pyBin, cliArgs, {
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, PUBLISH_SIZE_CHECK_SPEC: PLATFORMS_JSON },
      });
      if (res.status !== 0 && !res.stdout?.trim()) {
        throw new Error((res.stderr || res.stdout || 'spec.py failed').trim());
      }
      const parsed = JSON.parse(res.stdout.trim());
      const results = parsed.results || [];
      const blocked = results.some((r) => (r.fact ? r.fact.exists === false : r.exists === false) || (r.targets || []).some((t) => t.verdict === 'no'));
      return {
        platform: args?.platform || 'all',
        passed: !blocked,
        results,
        multi_image: parsed.multi_image || [],
      };
    }),

    mk('list_publish_platform_specs', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const spec = JSON.parse(fs.readFileSync(PLATFORMS_JSON, 'utf8'));
      const plats = Array.isArray(spec.platforms) ? spec.platforms : Object.values(spec.platforms || {});
      const q = (args?.query || '').trim().toLowerCase();
      const filtered = q
        ? plats.filter((p) => JSON.stringify(p).toLowerCase().includes(q))
        : plats;
      return { platforms: filtered };
    }),
  ];
}
