/**
 * SSP Service Adapter for ssp-cap-sql-ast-security-firewall
 * Binds manifest tool declarations to sandboxed SQL AST security evaluation and tenant audit logging.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSql } from './core/sql-parse.js';
import { Policy } from './core/policy.js';
import { AuditLog, redactSql, resolveAuditPath } from './core/audit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function collectSqlFilesInDir(dirAbs, sandbox, out = []) {
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dirAbs, entry.name);
    const realAbs = sandbox.assertNoSymlinkEscape(abs);
    const st = fs.statSync(realAbs);
    if (st.isDirectory()) {
      collectSqlFilesInDir(realAbs, sandbox, out);
    } else if (st.isFile() && /\.sql$/i.test(entry.name)) {
      out.push(realAbs);
    }
  }
  return out;
}

async function evaluateSingleSql(sqlText, polCfg, { dataDir, sandbox, writeAuditLog, redactAuditSql, sourceLabel = 'inline' }) {
  const piCheck = sandbox.sanitizeUntrustedText(sqlText, { field: `sql:${sourceLabel}`, maxLength: 65536 });
  const parsed = parseSql(sqlText);
  const securityMode = polCfg.security_mode === 'whitelist_emulate' ? 'whitelist_emulate' : 'blacklist';
  const strictQualified = polCfg.strict_qualified_grants !== false;
  const readOnly = polCfg.read_only === true;
  const disallowMulti = polCfg.disallow_multi_statement !== false;
  const allowDiscovery = polCfg.allow_schema_discovery !== false;
  const failOnParseError = polCfg.fail_on_parse_error !== false;

  const policy = new Policy({
    securityMode,
    forbiddenTables: Array.isArray(polCfg.forbidden_tables) ? polCfg.forbidden_tables : [],
    forbiddenColumns: Array.isArray(polCfg.forbidden_columns) ? polCfg.forbidden_columns : [],
    grantedTables: Array.isArray(polCfg.granted_tables) ? polCfg.granted_tables : [],
    grantedColumns: Array.isArray(polCfg.granted_columns) ? polCfg.granted_columns : [],
    strictDatabaseQualification: strictQualified,
    policySource: 'local',
  });

  const violations = [];
  let forbiddenTables = [];
  let forbiddenColumns = [];
  let matchedRules = [];

  if (parsed.parseError === true) {
    if (failOnParseError) {
      violations.push({
        code: 'SQL_PARSE_ERROR',
        message: `Failed to parse SQL (fail-closed): ${parsed.cause || 'syntax error'}`,
      });
    }
  } else if (!parsed.isSql) {
    violations.push({
      code: 'NOT_VALID_SQL',
      message: 'Input is empty or not recognized as a valid SQL statement (fail-closed).',
    });
  } else {
    const stmtCount = Number.isInteger(parsed.statementCount) ? parsed.statementCount : parsed.statementKinds.length;
    if (disallowMulti && stmtCount > 1) {
      violations.push({
        code: 'MULTI_STATEMENT_DISALLOWED',
        message: `Stacked/multi-statement SQL is disallowed (${stmtCount} statements detected).`,
      });
    }
    if (readOnly && parsed.mutating === true) {
      violations.push({
        code: 'MUTATING_STATEMENT_DISALLOWED',
        message: `Mutating SQL disallowed in read_only mode (${parsed.statementKinds.join(', ')}).`,
      });
    }
    if (!allowDiscovery && parsed.metadata === true && parsed.tables.length === 0) {
      violations.push({
        code: 'SCHEMA_DISCOVERY_DISALLOWED',
        message: 'Table-less schema discovery statement disallowed by policy.',
      });
    }

    const decision = policy.decide(parsed);
    forbiddenTables = decision.forbiddenTables;
    forbiddenColumns = decision.forbiddenColumns;
    matchedRules = decision.matchedRules;

    for (const t of forbiddenTables) {
      violations.push({
        code: 'FORBIDDEN_TABLE',
        resource: t,
        message: `Access denied for table: ${t}`,
      });
    }
    for (const c of forbiddenColumns) {
      violations.push({
        code: 'FORBIDDEN_COLUMN',
        resource: c,
        message: `Access denied for column: ${c}`,
      });
    }
  }

  const allowed = violations.length === 0;
  const redactedSql = redactSql(sqlText);
  let auditLogRelPath = null;

  if (writeAuditLog) {
    const auditAbs = resolveAuditPath(dataDir);
    const audit = new AuditLog({
      path: auditAbs,
      redactSql: redactAuditSql,
    });
    audit.append({
      toolName: 'validate_sql_security',
      outcome: allowed ? 'allow' : 'deny',
      securityMode,
      interceptMode: 'guard',
      policySource: 'local',
      reason: allowed ? '' : violations.map((v) => `${v.code}: ${v.message}`).join('; '),
      forbiddenTables,
      forbiddenColumns,
      matchedRules,
      inspectedTables: parsed.tables,
      statements: parsed.statementKinds,
      sql: sqlText,
    });
    await audit.flush();
    auditLogRelPath = sandbox.toRelative(auditAbs);
  }

  return {
    allowed,
    is_sql: parsed.isSql === true,
    statement_kinds: parsed.statementKinds,
    statement_count: Number.isInteger(parsed.statementCount) ? parsed.statementCount : parsed.statementKinds.length,
    tables: parsed.tables,
    columns: parsed.columns,
    mutating: parsed.mutating === true,
    metadata: parsed.metadata === true,
    violations,
    redacted_sql: redactedSql,
    audit_log_path: auditLogRelPath,
    prompt_injection_flags: piCheck.flags,
  };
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
    mkTool('validate_sql_security', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      const polCfg = (input.policy && typeof input.policy === 'object') ? input.policy : {};
      const writeAuditLog = input.write_audit_log !== false;
      const redactAuditSql = input.redact_audit_sql !== false;

      if (input.sql_path !== undefined) {
        const resolvedPath = sandbox.resolve(input.sql_path, { mustExist: true, allowRoot: true });
        const st = fs.statSync(resolvedPath);
        if (st.isDirectory()) {
          const sqlFiles = collectSqlFilesInDir(resolvedPath, sandbox);
          if (sqlFiles.length === 0) {
            return {
              allowed: true,
              is_sql: false,
              statement_kinds: [],
              statement_count: 0,
              tables: [],
              columns: [],
              mutating: false,
              metadata: false,
              violations: [],
              redacted_sql: '',
              audit_log_path: null,
              scanned_path: sandbox.toRelative(resolvedPath),
              sql_files_scanned: 0,
              file_results: [],
              prompt_injection_flags: [],
            };
          }
          const fileResults = [];
          const allKinds = new Set();
          const allTables = new Set();
          const allColumns = new Set();
          const allViolations = [];
          const allPiFlags = [];
          let anyMutating = false;
          let anyMetadata = false;
          let totalStatements = 0;
          let auditPath = null;

          for (const f of sqlFiles) {
            const rel = sandbox.toRelative(f);
            const content = fs.readFileSync(f, 'utf8');
            const res = await evaluateSingleSql(content, polCfg, {
              dataDir,
              sandbox,
              writeAuditLog,
              redactAuditSql,
              sourceLabel: rel,
            });
            fileResults.push({ file: rel, ...res });
            for (const k of res.statement_kinds) allKinds.add(k);
            for (const t of res.tables) allTables.add(t);
            for (const c of res.columns) allColumns.add(c);
            for (const v of res.violations) allViolations.push({ file: rel, ...v });
            allPiFlags.push(...res.prompt_injection_flags);
            if (res.mutating) anyMutating = true;
            if (res.metadata) anyMetadata = true;
            totalStatements += res.statement_count;
            if (res.audit_log_path) auditPath = res.audit_log_path;
          }

          return {
            allowed: allViolations.length === 0,
            is_sql: fileResults.some((r) => r.is_sql),
            statement_kinds: [...allKinds],
            statement_count: totalStatements,
            tables: [...allTables].sort(),
            columns: [...allColumns].sort(),
            mutating: anyMutating,
            metadata: anyMetadata,
            violations: allViolations,
            redacted_sql: fileResults.map((r) => `-- ${r.file}\n${r.redacted_sql}`).join('\n'),
            audit_log_path: auditPath,
            scanned_path: sandbox.toRelative(resolvedPath),
            sql_files_scanned: sqlFiles.length,
            file_results: fileResults,
            prompt_injection_flags: allPiFlags,
          };
        }

        if (!st.isFile()) {
          throw new Error(`sql_path must reference a regular file or directory: ${input.sql_path}`);
        }
        const sqlText = fs.readFileSync(resolvedPath, 'utf8');
        const rel = sandbox.toRelative(resolvedPath);
        const res = await evaluateSingleSql(sqlText, polCfg, {
          dataDir,
          sandbox,
          writeAuditLog,
          redactAuditSql,
          sourceLabel: rel,
        });
        return { ...res, scanned_path: rel };
      }

      if (typeof input.sql === 'string') {
        return evaluateSingleSql(input.sql, polCfg, {
          dataDir,
          sandbox,
          writeAuditLog,
          redactAuditSql,
          sourceLabel: 'inline',
        });
      }

      throw new Error('Missing required parameter: provide either sql (string) or sql_path (string).');
    }),
  ];
}
