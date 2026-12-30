/**
 * SSP Service Adapter for ssp-cap-schema-er-migration-audit
 * Runs ONLY headless offline commands (inspect, audit, dryrun, seed) against co-located
 * src/core/bin/schemadock.cjs + libpg-query.wasm with HOME/YUNFAN_HOME/SCHEMADOCK_HOME strictly bound to --data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
export const ENGINE_BIN = path.join(PKG_ROOT, 'src', 'core', 'bin', 'schemadock.cjs');
export const ENGINE_WASM = path.join(PKG_ROOT, 'src', 'core', 'bin', 'libpg-query.wasm');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertDirTreeSafe(absDir, sandbox) {
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(absDir, entry.name);
    sandbox.assertNoSymlinkEscape(full);
    if (entry.isDirectory()) {
      assertDirTreeSafe(full, sandbox);
    }
  }
}

/**
 * Determine whether a SQL argument is attempting to reference a file path (or traversal)
 * rather than inline SQL text.
 */
function looksLikeFilePath(value) {
  const s = value.trim();
  if (!s || s.includes('\n')) return false;
  if (s.includes('\0')) return true;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) return true;
  if (s.startsWith('/') || s.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/\.(?:sql|prisma|ts)$/i.test(s) && !/\s+(?:TABLE|INDEX|FROM|WHERE|INTO|SELECT)\b/i.test(s)) return true;
  return false;
}

function runEngine(subcommand, subArgs, dataDir) {
  const allowed = new Set(['inspect', 'audit', 'dryrun', 'seed']);
  if (!allowed.has(subcommand)) {
    throw new Error(`Disallowed subcommand in headless offline mode: ${subcommand}`);
  }
  const stateDir = path.join(dataDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: dataDir,
    USERPROFILE: dataDir,
    XDG_CONFIG_HOME: path.join(dataDir, '.config'),
    XDG_DATA_HOME: path.join(dataDir, '.local'),
    YUNFAN_HOME: dataDir,
    SCHEMADOCK_HOME: stateDir,
    DO_NOT_TRACK: '1',
    YUNFAN_NO_ATTRIBUTION: '1',
  };

  const res = spawnSync(
    process.execPath,
    ['--no-warnings', ENGINE_BIN, subcommand, ...subArgs],
    {
      cwd: dataDir,
      env,
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 20 * 1024 * 1024,
    }
  );

  return {
    exitCode: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function parseJsonStdout(res, contextLabel) {
  if (!res.stdout) {
    throw new Error(`${contextLabel} produced empty output (exit=${res.exitCode}): ${res.stderr || 'unknown error'}`);
  }
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(`${contextLabel} returned non-JSON output (exit=${res.exitCode}): ${res.stdout.slice(0, 400)}`);
  }
}

function sanitizeWarningsPaths(warnings, dataDir) {
  if (!Array.isArray(warnings)) return [];
  return warnings.map((w) => String(w).split(dataDir).join('<dataDir>'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));

  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      handler,
    };
  };

  return [
    mkTool('inspect_schema_er', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      const format = input.format ?? 'json';
      if (format !== 'json' && format !== 'mermaid') {
        throw new Error(`Unsupported format: ${String(format)} (expected "json" or "mermaid")`);
      }

      // Validate path arguments FIRST (catches ../../etc/passwd, /etc/passwd, symlinks)
      let absTarget;
      let modeFlag;
      if (input.file_path !== undefined) {
        absTarget = sandbox.resolve(input.file_path, { mustExist: true, allowRoot: true });
        modeFlag = fs.statSync(absTarget).isDirectory() ? '--repo' : '--file';
      } else if (input.repo_path !== undefined) {
        absTarget = sandbox.resolve(input.repo_path, { mustExist: true, allowRoot: true });
        modeFlag = fs.statSync(absTarget).isDirectory() ? '--repo' : '--file';
      } else {
        absTarget = sandbox.root;
        modeFlag = '--repo';
      }

      if (modeFlag === '--repo') {
        assertDirTreeSafe(absTarget, sandbox);
      } else {
        sandbox.assertNoSymlinkEscape(absTarget);
      }

      const promptFlags = [];
      if (modeFlag === '--file') {
        const rawText = fs.readFileSync(absTarget, 'utf8');
        const check = sandbox.sanitizeUntrustedText(rawText, { field: sandbox.toRelative(absTarget), maxLength: 200_000 });
        promptFlags.push(...check.flags);
      }

      const res = runEngine('inspect', [modeFlag, absTarget, '--format', format], dataDir);
      if (res.exitCode !== 0 && !res.stdout) {
        throw new Error(`inspect_schema_er failed (exit=${res.exitCode}): ${res.stderr}`);
      }

      if (format === 'mermaid') {
        return {
          ok: true,
          format: 'mermaid',
          mermaid: res.stdout,
          prompt_injection_flags: promptFlags,
        };
      }

      const parsed = parseJsonStdout(res, 'inspect_schema_er');
      return {
        ok: true,
        dialect: parsed.dialect || 'unknown',
        tables: Array.isArray(parsed.tables) ? parsed.tables : [],
        relations: Array.isArray(parsed.relations) ? parsed.relations : [],
        source_files: Array.isArray(parsed.sourceFiles) ? parsed.sourceFiles : [],
        warnings: sanitizeWarningsPaths(parsed.warnings, dataDir),
        prompt_injection_flags: promptFlags,
      };
    }),

    mkTool('audit_sql_migration', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.migration_sql !== 'string' || args.migration_sql.trim() === '') {
        throw new Error('Missing required non-empty string parameter: migration_sql');
      }

      let schemaAbs = null;
      let schemaFlag = null;
      if (args.schema_path !== undefined) {
        schemaAbs = sandbox.resolve(args.schema_path, { mustExist: true, allowRoot: true });
        schemaFlag = fs.statSync(schemaAbs).isDirectory() ? '--repo' : '--schema';
        if (schemaFlag === '--repo') assertDirTreeSafe(schemaAbs, sandbox);
        else sandbox.assertNoSymlinkEscape(schemaAbs);
      }

      let migrationArg = args.migration_sql;
      let sqlTextForScan = args.migration_sql;
      if (looksLikeFilePath(args.migration_sql)) {
        const absSql = sandbox.resolve(args.migration_sql, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(absSql);
        migrationArg = absSql;
        sqlTextForScan = fs.readFileSync(absSql, 'utf8');
      }

      const dialect = args.dialect ?? 'postgres';
      if (!['postgres', 'mysql', 'sqlite', 'auto'].includes(dialect)) {
        throw new Error(`Unsupported dialect: ${String(dialect)}`);
      }
      const locale = args.locale ?? 'zh';
      if (!['zh', 'en'].includes(locale)) {
        throw new Error(`Unsupported locale: ${String(locale)}`);
      }

      const piCheck = sandbox.sanitizeUntrustedText(sqlTextForScan, { field: 'migration_sql', maxLength: 200_000 });

      const cliArgs = ['--migration', migrationArg, '--dialect', dialect, '--locale', locale];
      if (schemaAbs && schemaFlag) {
        cliArgs.push(schemaFlag, schemaAbs);
      }

      const res = runEngine('audit', cliArgs, dataDir);
      const parsed = parseJsonStdout(res, 'audit_sql_migration');
      return {
        ok: true,
        score: parsed.safetyScore,
        risk_level: parsed.riskLevel,
        engine: parsed.engine,
        statements_analyzed: parsed.statementsAnalyzed ?? 0,
        risks: Array.isArray(parsed.findings) ? parsed.findings : [],
        expand_and_contract_plan: Array.isArray(parsed.expandAndContractPlan) ? parsed.expandAndContractPlan : [],
        summary: parsed.summary || '',
        prompt_injection_flags: piCheck.flags,
      };
    }),

    mkTool('dryrun_sql_sandbox', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.candidate_sql !== 'string' || args.candidate_sql.trim() === '') {
        throw new Error('Missing required non-empty string parameter: candidate_sql');
      }

      let schemaAbs = null;
      let schemaFlag = null;
      if (args.schema_path !== undefined) {
        schemaAbs = sandbox.resolve(args.schema_path, { mustExist: true, allowRoot: true });
        schemaFlag = fs.statSync(schemaAbs).isDirectory() ? '--repo' : '--schema';
        if (schemaFlag === '--repo') assertDirTreeSafe(schemaAbs, sandbox);
        else sandbox.assertNoSymlinkEscape(schemaAbs);
      }

      let sqlArg = args.candidate_sql;
      if (looksLikeFilePath(args.candidate_sql)) {
        const absSql = sandbox.resolve(args.candidate_sql, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(absSql);
        sqlArg = absSql;
      }

      const rows = args.rows === undefined ? 5 : Number(args.rows);
      if (!Number.isInteger(rows) || rows < 0 || rows > 100) {
        throw new Error('rows must be an integer between 0 and 100');
      }
      const locale = args.locale ?? 'en';
      if (!['zh', 'en'].includes(locale)) {
        throw new Error(`Unsupported locale: ${String(locale)}`);
      }

      const cliArgs = ['--sql', sqlArg, '--rows', String(rows), '--locale', locale];
      if (schemaAbs && schemaFlag) {
        cliArgs.push(schemaFlag, schemaAbs);
      }

      const res = runEngine('dryrun', cliArgs, dataDir);
      const parsed = parseJsonStdout(res, 'dryrun_sql_sandbox');
      return {
        ok: Boolean(parsed.ok),
        refused: Boolean(parsed.refused),
        rolled_back: Boolean(parsed.rolledBack),
        result: parsed,
        ...(res.stderr ? { quota_notice: res.stderr } : {}),
      };
    }),

    mkTool('seed_synthetic_data', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      let absTarget;
      let modeFlag;
      if (input.file_path !== undefined) {
        absTarget = sandbox.resolve(input.file_path, { mustExist: true, allowRoot: true });
        modeFlag = fs.statSync(absTarget).isDirectory() ? '--repo' : '--file';
      } else if (input.repo_path !== undefined) {
        absTarget = sandbox.resolve(input.repo_path, { mustExist: true, allowRoot: true });
        modeFlag = fs.statSync(absTarget).isDirectory() ? '--repo' : '--file';
      } else {
        absTarget = sandbox.root;
        modeFlag = '--repo';
      }

      if (modeFlag === '--repo') assertDirTreeSafe(absTarget, sandbox);
      else sandbox.assertNoSymlinkEscape(absTarget);

      const rows = input.rows === undefined ? 5 : Number(input.rows);
      if (!Number.isInteger(rows) || rows < 1 || rows > 100) {
        throw new Error('rows must be an integer between 1 and 100');
      }
      const format = input.format ?? 'json';
      if (format !== 'json' && format !== 'sql') {
        throw new Error(`Unsupported format: ${String(format)} (expected "json" or "sql")`);
      }
      const locale = input.locale ?? 'en';
      if (!['zh', 'en'].includes(locale)) {
        throw new Error(`Unsupported locale: ${String(locale)}`);
      }

      const res = runEngine('seed', [modeFlag, absTarget, '--rows', String(rows), '--format', format, '--locale', locale], dataDir);
      if (res.exitCode !== 0 && !res.stdout) {
        throw new Error(`seed_synthetic_data failed (exit=${res.exitCode}): ${res.stderr}`);
      }

      if (format === 'sql') {
        return {
          ok: true,
          format: 'sql',
          sql: res.stdout,
          ...(res.stderr ? { quota_notice: res.stderr } : {}),
        };
      }

      const parsed = parseJsonStdout(res, 'seed_synthetic_data');
      return {
        ok: true,
        format: 'json',
        data: parsed,
        ...(res.stderr ? { quota_notice: res.stderr } : {}),
      };
    }),
  ];
}
