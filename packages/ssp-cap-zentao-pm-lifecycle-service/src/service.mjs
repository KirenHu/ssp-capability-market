import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  buildCliArgs,
  localConfigPath,
  readCurrentProfileInfo,
  resolveBundledCliBin,
  runZentao,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const SHELL_META_RE = /[;&|`$><\n\r\0]/;

function assertSafeArgValue(val, label) {
  if (typeof val === 'string') {
    if (SHELL_META_RE.test(val)) {
      const e = new Error(`Rejected unsafe shell metacharacter in ${label}`);
      e.code = 'E_ARG_INJECTION';
      throw e;
    }
    if (/^--[a-z]/i.test(val.trim())) {
      const e = new Error(`Rejected unexpected CLI flag injection in ${label}: ${val}`);
      e.code = 'E_ARG_INJECTION';
      throw e;
    }
  } else if (Array.isArray(val)) {
    val.forEach((item, i) => assertSafeArgValue(item, `${label}[${i}]`));
  } else if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (SHELL_META_RE.test(k) || k.startsWith('-')) {
        const e = new Error(`Rejected unsafe key in ${label}: ${k}`);
        e.code = 'E_ARG_INJECTION';
        throw e;
      }
      assertSafeArgValue(v, `${label}.${k}`);
    }
  }
}

function scrubSecrets(text, cfgPath) {
  let out = String(text ?? '');
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      for (const p of raw.profiles || []) {
        if (p?.token && p.token.length >= 4) out = out.split(p.token).join('[REDACTED]');
        if (p?.password && p.password.length >= 4) out = out.split(p.password).join('[REDACTED]');
      }
    }
  } catch {}
  return out;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const def = manifest.tools[0];

  return [
    {
      name: def.name,
      description: def.description,
      inputSchema: def.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const cfgFile = path.join(dataDir, 'zentao.json');
        process.env.SSP_DATA_DIR = dataDir;
        process.env.ZENTAO_CONFIG_FILE = cfgFile;

        const mod = input.module;
        const action = input.action;
        if (!mod && !action) {
          const prof = readCurrentProfileInfo();
          return {
            ok: true,
            module: 'auth',
            action: 'status',
            data: {
              configured: Boolean(prof),
              server: prof?.server || null,
              account: prof?.account || null,
              bundled_cli_ready: Boolean(resolveBundledCliBin()),
            },
            error: null,
          };
        }

        assertSafeArgValue(mod, 'module');
        assertSafeArgValue(action, 'action');
        if (input.args !== undefined) assertSafeArgValue(input.args, 'args');
        if (input.pick !== undefined) assertSafeArgValue(input.pick, 'pick');

        if (mod === 'auth' && action === 'status') {
          const prof = readCurrentProfileInfo();
          return {
            ok: true,
            module: mod,
            action,
            data: {
              configured: Boolean(prof),
              server: prof?.server || null,
              account: prof?.account || null,
              config_rel_path: path.relative(dataDir, cfgFile),
              bundled_cli_ready: Boolean(resolveBundledCliBin()),
            },
            error: null,
          };
        }

        const extra = input.args && typeof input.args === 'object' ? input.args : {};
        const pickStr = Array.isArray(input.pick) && input.pick.length > 0 ? input.pick.join(',') : undefined;
        const cliArgs = buildCliArgs({
          module: mod,
          action,
          ...extra,
          ...(pickStr ? { pick: pickStr } : {}),
        });

        try {
          const res = await runZentao(cliArgs);
          const pi = sanitizeUntrustedText(JSON.stringify(res.data ?? '')).flags;
          return {
            ok: true,
            module: mod,
            action,
            data: res.data ?? null,
            error: null,
            ...(pi.length > 0 ? { security_warnings: pi } : {}),
          };
        } catch (err) {
          const cleanMsg = scrubSecrets(err?.message || String(err), cfgFile);
          return {
            ok: false,
            module: mod,
            action,
            data: null,
            error: {
              code: String(err?.code || 'E_ZENTAO_ERROR'),
              message: cleanMsg,
            },
          };
        }
      },
    },
  ];
}
