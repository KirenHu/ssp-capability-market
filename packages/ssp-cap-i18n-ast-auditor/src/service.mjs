/**
 * SSP Service Adapter for ssp-cap-i18n-ast-auditor
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const ENGINE_CJS = path.join(__dirname, 'core/glotgrid.cjs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function runGlotgrid(subcmd, extraArgs, dataDir) {
  const tmpDir = path.join(dataDir, '.tmp');
  const stateDir = path.join(dataDir, '.state');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: dataDir,
    TMPDIR: tmpDir,
    YUNFAN_HOME: dataDir,
    GLOTGRID_HOME: stateDir,
    DO_NOT_TRACK: '1',
    YUNFAN_NO_ATTRIBUTION: '1',
  };
  const res = spawnSync(process.execPath, [ENGINE_CJS, subcmd, ...extraArgs], {
    encoding: 'utf8',
    env,
    timeout: 60000,
    maxBuffer: 20 * 1024 * 1024,
  });
  let parsed = null;
  const rawOut = (res.stdout || '').trim();
  if (rawOut) {
    try { parsed = JSON.parse(rawOut); } catch {
      const idx = rawOut.indexOf('{');
      if (idx >= 0) { try { parsed = JSON.parse(rawOut.slice(idx)); } catch {} }
    }
  }
  return { exitCode: res.status ?? -1, parsed, stdout: rawOut, stderr: (res.stderr || '').trim() };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('i18n_audit_locales', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.workspace_path !== 'string') {
        throw new Error('Missing required string parameter: workspace_path');
      }
      const absWs = sandbox.resolve(args.workspace_path, { mustExist: true, allowRoot: true });
      const cliArgs = ['--workspace', absWs, '--json'];
      if (args.base_locale) cliArgs.push('--base', String(args.base_locale));
      if (args.no_code_orphans) cliArgs.push('--no-code-orphans');
      const r = runGlotgrid('audit', cliArgs, dataDir);
      return {
        workspace: sandbox.toRelative(absWs),
        exit_code: r.exitCode,
        gate_passed: r.exitCode === 0,
        result: r.parsed ?? { raw_stdout: r.stdout, raw_stderr: r.stderr },
      };
    }),

    mkTool('i18n_scan_hardcoded_strings', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.workspace_path !== 'string') {
        throw new Error('Missing required string parameter: workspace_path');
      }
      const absWs = sandbox.resolve(args.workspace_path, { mustExist: true, allowRoot: true });
      const r = runGlotgrid('scan', ['--workspace', absWs, '--json'], dataDir);
      return {
        workspace: sandbox.toRelative(absWs),
        exit_code: r.exitCode,
        result: r.parsed ?? { raw_stdout: r.stdout, raw_stderr: r.stderr },
      };
    }),

    mkTool('i18n_prepare_translation_batch', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.workspace_path !== 'string') {
        throw new Error('Missing required string parameter: workspace_path');
      }
      const absWs = sandbox.resolve(args.workspace_path, { mustExist: true, allowRoot: true });
      const cliArgs = ['--workspace', absWs, '--json'];
      if (args.base_locale) cliArgs.push('--base', String(args.base_locale));
      if (Array.isArray(args.locales) && args.locales.length > 0) cliArgs.push('--locales', args.locales.join(','));
      if (Number.isInteger(args.max_keys) && args.max_keys > 0) cliArgs.push('--max-keys', String(args.max_keys));
      const r = runGlotgrid('batch', cliArgs, dataDir);
      return {
        workspace: sandbox.toRelative(absWs),
        exit_code: r.exitCode,
        result: r.parsed ?? { raw_stdout: r.stdout, raw_stderr: r.stderr },
      };
    }),
  ];
}
