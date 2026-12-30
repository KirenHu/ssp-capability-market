/**
 * SSP Service Adapter for ssp-cap-xlsx-native-engine
 * Binds manifest tool declarations to pure-JS native OOXML Excel engine strictly inside --data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { performCreate } from './core/create.js';
import { performEdit, persistCalculatedCaches } from './core/edit.js';
import { inspectWorkbook, readWorkbookRange } from './core/read.js';
import { openWorkbook } from './core/workbook.js';
import { evaluateWorkbook } from './core/evaluate.js';
import { analyzeWorkbook } from './core/analyze.js';
import { profileWorkbook } from './core/profile.js';
import { qualityWorkbook } from './core/quality.js';
import { readFileBounded, resolveFilePath, versionOf, writeFileAtomic } from './core/fsutil.js';
import { appendAudit, editAuditRecord } from './core/audit.js';
import { auditFile, backupDirectory } from './core/workspace.js';
import { formatCellRef } from './core/refs.js';
import { XlsxError } from './core/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const XLSX_EXTS = new Set(['.xlsx', '.xlsm', '.xltx', '.xltm']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolveWorkbookPath(sandbox, userPath, { allowRoot = false } = {}) {
  if (typeof userPath !== 'string' || userPath.trim().length === 0) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'file_path must be a non-empty string.');
  }
  const trimmed = userPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory expansion (~) is forbidden: ${userPath}`);
  }
  // Use core resolveFilePath (which enforces sandbox) + sandbox.resolve allowRoot check
  const resolved = resolveFilePath(trimmed, sandbox.root);
  return sandbox.resolve(resolved, { mustExist: false, allowRoot });
}

function listWorkbooksInDir(dirPath, sandbox) {
  const files = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    sandbox.assertNoSymlinkEscape(full);
    if (entry.isFile() && XLSX_EXTS.has(path.extname(entry.name).toLowerCase())) {
      const st = fs.statSync(full);
      files.push({
        file: sandbox.toRelative(full),
        bytes: st.size,
      });
    }
  }
  return files;
}

function scanValueMatrixForPromptInjection(values, sandbox, sheetName) {
  const flags = [];
  if (!Array.isArray(values)) return flags;
  for (let r = 0; r < values.length; r += 1) {
    const row = values[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c += 1) {
      const v = row[c];
      if (typeof v === 'string' && v.length > 0) {
        const res = sandbox.sanitizeUntrustedText(v, { field: `${sheetName}!R${r + 1}C${c + 1}` });
        if (res.flagged) flags.push(...res.flags);
      }
    }
  }
  return flags;
}

function extractEvaluationErrors(evaluated) {
  const errors = [];
  if (!evaluated) return errors;
  for (const entry of evaluated.calculated || []) {
    if (entry.value && typeof entry.value === 'object' && typeof entry.value.error === 'string') {
      errors.push({
        sheet: entry.sheet,
        ref: entry.ref,
        code: entry.value.error,
        kind: 'formula_error',
      });
    }
  }
  for (const entry of evaluated.unsupported || []) {
    const isCircular = /circular/i.test(String(entry.reason || ''));
    errors.push({
      sheet: entry.sheet,
      ref: entry.ref,
      formula: entry.formula,
      code: isCircular ? 'CIRCULAR_REF' : 'UNSUPPORTED_FORMULA',
      reason: entry.reason,
      kind: isCircular ? 'circular_reference' : 'unsupported',
    });
  }
  return errors;
}

/**
 * Translate declarative sheet objects (`{ name, rows, values, formulas, cells, style, tables, charts, operations }`)
 * into `performCreate` sheet names and operations.
 */
function buildCreatePlan(rawSheets, extraOperations = []) {
  const sheetNames = [];
  const operations = [];

  if (Array.isArray(rawSheets) && rawSheets.length > 0) {
    rawSheets.forEach((entry, idx) => {
      if (typeof entry === 'string') {
        sheetNames.push(entry);
        return;
      }
      if (!entry || typeof entry !== 'object') {
        throw new XlsxError('INVALID_OPERATION', `sheets[${idx}] must be an object or string`);
      }
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `Sheet${idx + 1}`;
      sheetNames.push(name);

      const matrixValues = Array.isArray(entry.rows) ? entry.rows : (Array.isArray(entry.values) ? entry.values : null);
      if (matrixValues && matrixValues.length > 0) {
        const maxCols = Math.max(1, ...matrixValues.map((r) => (Array.isArray(r) ? r.length : 0)));
        const startRef = typeof entry.startCell === 'string' ? entry.startCell : 'A1';
        const endRef = formatCellRef(matrixValues.length, maxCols);
        const range = entry.range || `${startRef}:${endRef}`;
        const vals = [];
        const fmls = [];
        let hasFormula = false;
        let hasValue = false;
        for (const row of matrixValues) {
          const vRow = [];
          const fRow = [];
          for (let c = 0; c < maxCols; c += 1) {
            const cell = Array.isArray(row) ? row[c] : null;
            if (typeof cell === 'string' && cell.startsWith('=') && entry.valueType !== 'text') {
              vRow.push(null);
              fRow.push(cell);
              hasFormula = true;
            } else {
              vRow.push(cell === undefined ? null : cell);
              fRow.push(null);
              if (cell !== undefined && cell !== null) hasValue = true;
            }
          }
          vals.push(vRow);
          fmls.push(fRow);
        }
        const op = { op: 'set', sheet: name, range };
        if (hasValue) op.values = vals;
        if (hasFormula) op.formulas = fmls;
        if (entry.style && typeof entry.style === 'object') op.style = entry.style;
        if (entry.valueType) op.valueType = entry.valueType;
        if (hasValue || hasFormula || op.style) operations.push(op);
      }

      if (Array.isArray(entry.formulas) && entry.formulas.length > 0) {
        const maxCols = Math.max(1, ...entry.formulas.map((r) => (Array.isArray(r) ? r.length : 0)));
        const range = entry.formulaRange || `A1:${formatCellRef(entry.formulas.length, maxCols)}`;
        operations.push({ op: 'set', sheet: name, range, formulas: entry.formulas });
      }

      if (Array.isArray(entry.cells) && entry.cells.length > 0) {
        operations.push({ op: 'set', sheet: name, cells: entry.cells });
      }

      if (Array.isArray(entry.styles)) {
        for (const st of entry.styles) {
          operations.push({ op: 'style', sheet: name, ...st });
        }
      }

      if (Array.isArray(entry.tables)) {
        for (const tbl of entry.tables) {
          operations.push({ op: 'table', sheet: name, action: 'create', ...tbl });
        }
      }

      if (Array.isArray(entry.charts)) {
        for (const ch of entry.charts) {
          operations.push({ op: 'chart', sheet: name, action: 'create', ...ch });
        }
      }

      if (Array.isArray(entry.operations)) {
        for (const subOp of entry.operations) {
          operations.push(subOp.sheet ? subOp : { sheet: name, ...subOp });
        }
      }
    });
  }

  if (Array.isArray(extraOperations)) {
    for (const op of extraOperations) operations.push(op);
  }
  return { sheetNames: sheetNames.length > 0 ? sheetNames : undefined, operations };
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
    mkTool('xlsx_inspect_and_read', async (args, { sandbox }) => {
      if (!args || typeof args.file_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: file_path');
      }
      const resolved = resolveWorkbookPath(sandbox, args.file_path, { allowRoot: true });

      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        const files = listWorkbooksInDir(resolved, sandbox);
        return {
          ok: true,
          mode: 'directory_listing',
          directory: sandbox.toRelative(resolved),
          files,
          sheets: [],
          rows: [],
          summary: { workbook_count: files.length },
          prompt_injection_flags: [],
        };
      }

      const ext = path.extname(resolved).toLowerCase();
      if (ext === '.xls' || ext === '.xlsb' || ext === '.ods') {
        throw new XlsxError(
          'UNSUPPORTED_FORMAT',
          `Legacy format ${ext} is not supported in headless offline OOXML engine; convert to .xlsx first.`
        );
      }
      if (!XLSX_EXTS.has(ext)) {
        throw new XlsxError('UNSUPPORTED_FORMAT', `Unsupported workbook extension: ${ext || '(none)'}`);
      }

      const { buffer, stat } = await readFileBounded(resolved, MAX_FILE_BYTES);
      const version = versionOf(buffer);
      const workbook = openWorkbook(buffer, { filePath: resolved });
      const fileMeta = {
        path: sandbox.toRelative(resolved),
        bytes: stat.size,
        version,
        extension: ext,
      };
      const mode = args.mode || 'inspect';

      if (mode === 'inspect') {
        const inspected = inspectWorkbook(workbook, { sheet: args.sheet }, fileMeta);
        const flags = [];
        for (const s of inspected.sheets || []) {
          const check = sandbox.sanitizeUntrustedText(s.name, { field: `sheet:${s.name}` });
          if (check.flagged) flags.push(...check.flags);
        }
        return {
          ok: true,
          mode,
          file: inspected.file,
          sheets: inspected.sheets,
          summary: inspected.summary || {},
          warnings: inspected.warnings || [],
          prompt_injection_flags: flags,
        };
      }

      if (mode === 'values' || mode === 'formulas' || mode === 'both') {
        const read = readWorkbookRange(
          workbook,
          {
            sheet: args.sheet,
            range: args.range,
            include: mode === 'values' ? ['merges', 'layout'] : ['formulas', 'merges', 'layout', 'tables'],
          },
          fileMeta
        );
        const flags = scanValueMatrixForPromptInjection(read.values, sandbox, read.sheet);
        return {
          ok: true,
          mode,
          file: read.file,
          sheet: read.sheet,
          range: read.range,
          rows: mode === 'formulas' ? [] : read.values,
          formulas: mode === 'values' ? undefined : (read.formulas || {}),
          types: read.types || {},
          summary: {
            rows: read.rows,
            columns: read.columns,
            formula_count: Object.keys(read.formulas || {}).length,
          },
          prompt_injection_flags: flags,
        };
      }

      if (mode === 'profile') {
        const profile = profileWorkbook(workbook, { sheet: args.sheet });
        return {
          ok: true,
          mode,
          file: fileMeta,
          sheets: profile.sheets || [],
          summary: profile.summary || {},
          profile,
        };
      }

      if (mode === 'analyze') {
        const analysis = analyzeWorkbook(workbook, { sheet: args.sheet });
        const evaluated = evaluateWorkbook(workbook, { sheet: args.sheet });
        const errors = extractEvaluationErrors(evaluated);
        return {
          ok: true,
          mode,
          file: fileMeta,
          sheets: workbook.listSheets().map((s) => s.name),
          summary: {
            formula_checked: evaluated.checked,
            calculated_count: evaluated.calculated.length,
            unsupported_count: evaluated.unsupported.length,
            error_count: errors.length,
          },
          analysis,
          evaluation: {
            checked: evaluated.checked,
            calculated: evaluated.calculated,
            unsupported: evaluated.unsupported,
            mismatch: evaluated.mismatch,
            errors,
          },
        };
      }

      if (mode === 'quality') {
        const quality = qualityWorkbook(workbook, { sheet: args.sheet });
        return {
          ok: true,
          mode,
          file: fileMeta,
          sheets: workbook.listSheets().map((s) => s.name),
          summary: quality.summary || {},
          quality,
        };
      }

      throw new XlsxError('INVALID_ARGUMENT', `Unsupported mode: ${mode}`);
    }),

    mkTool('xlsx_create_workbook', async (args, { sandbox }) => {
      if (!args || typeof args.file_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: file_path');
      }
      const resolved = resolveWorkbookPath(sandbox, args.file_path, { allowRoot: false });
      const { sheetNames, operations } = buildCreatePlan(args.sheets, args.operations);
      const bDir = backupDirectory(sandbox.root);

      const created = await performCreate({
        filePath: resolved,
        cwd: sandbox.root,
        sheets: sheetNames,
        operations,
        overwrite: args.overwrite === true,
        recalc: true,
        backupDir: bDir,
      });

      let version = created.version;
      let recalculatedCount = 0;
      let errors = [];

      if (args.recalculate !== false) {
        const bytes = fs.readFileSync(resolved);
        const wb = openWorkbook(bytes, { filePath: resolved });
        const evaluated = evaluateWorkbook(wb);
        errors = extractEvaluationErrors(evaluated);
        if (evaluated.calculated.length > 0) {
          const cacheStats = persistCalculatedCaches(wb, evaluated);
          recalculatedCount = cacheStats.cached;
          if (cacheStats.cached > 0) {
            const saved = wb.save();
            await writeFileAtomic(resolved, saved.buffer);
            version = versionOf(saved.buffer);
          }
        }
      }

      await appendAudit(sandbox.root, {
        tool: 'xlsx_create_workbook',
        path: sandbox.toRelative(resolved),
        version,
        sheets: created.sheets,
      });

      return {
        ok: true,
        file: sandbox.toRelative(resolved),
        version,
        sheets: created.sheets,
        bytes: fs.statSync(resolved).size,
        recalculated_count: recalculatedCount,
        errors,
        warnings: created.warnings || [],
      };
    }),

    mkTool('xlsx_edit_and_recalc', async (args, { sandbox }) => {
      if (!args || typeof args.file_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: file_path');
      }
      const resolved = resolveWorkbookPath(sandbox, args.file_path, { allowRoot: false });
      const bDir = backupDirectory(sandbox.root);
      const recalculate = args.recalculate !== false;
      const operations = Array.isArray(args.operations) ? args.operations : [];

      if (operations.length === 0) {
        // Pure offline formula evaluation / cache persistence mode
        const { buffer } = await readFileBounded(resolved, MAX_FILE_BYTES);
        const wb = openWorkbook(buffer, { filePath: resolved });
        const evaluated = evaluateWorkbook(wb);
        const errors = extractEvaluationErrors(evaluated);
        let recalculatedCount = 0;
        let version = versionOf(buffer);
        if (recalculate && evaluated.calculated.length > 0) {
          const cacheStats = persistCalculatedCaches(wb, evaluated);
          recalculatedCount = cacheStats.cached;
          if (cacheStats.cached > 0) {
            const saved = wb.save();
            await writeFileAtomic(resolved, saved.buffer);
            version = versionOf(saved.buffer);
          }
        }
        return {
          ok: true,
          file: sandbox.toRelative(resolved),
          version,
          recalculated_count: recalculatedCount,
          calculated: evaluated.calculated,
          unsupported: evaluated.unsupported,
          backup_id: '',
          errors,
          warnings: [],
        };
      }

      const editRes = await performEdit({
        filePath: resolved,
        cwd: sandbox.root,
        operations,
        backup: args.backup !== false,
        backupDir: bDir,
        recalc: true,
        calculate: recalculate,
        calculateAll: recalculate,
        maxFileBytes: MAX_FILE_BYTES,
      });

      // Evaluate final persisted workbook to collect full deterministic errors (incl. circular refs / #DIV/0! / #REF!)
      const finalBytes = fs.readFileSync(resolved);
      const finalWb = openWorkbook(finalBytes, { filePath: resolved });
      const evaluated = evaluateWorkbook(finalWb);
      const errors = extractEvaluationErrors(evaluated);

      const backupPathAbs = editRes.backup ? String(editRes.backup) : '';
      const backupId = backupPathAbs ? path.basename(backupPathAbs) : '';
      const backupRel = backupPathAbs ? sandbox.toRelative(backupPathAbs) : '';

      if (editRes.ok && editRes.unchanged !== true) {
        await appendAudit(
          sandbox.root,
          editAuditRecord({
            tool: 'xlsx_edit_and_recalc',
            actor: { user: 'ssp-tenant' },
            filePath: sandbox.toRelative(resolved),
            result: editRes,
          })
        );
      }

      return {
        ok: true,
        file: sandbox.toRelative(resolved),
        version: editRes.version,
        recalculated_count: editRes.calculation?.cached ?? evaluated.calculated.length,
        backup_id: backupId,
        backup_path: backupRel,
        audit_path: sandbox.toRelative(auditFile(sandbox.root)),
        changes: editRes.changes,
        reference_changes: editRes.referenceChanges || [],
        calculated: evaluated.calculated,
        unsupported: evaluated.unsupported,
        errors,
        warnings: editRes.warnings || [],
      };
    }),
  ];
}
