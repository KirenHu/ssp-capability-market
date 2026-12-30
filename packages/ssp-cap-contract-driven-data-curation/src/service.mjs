import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  doInit, doPin, doStatus, doSubmit, doCompare, doApply,
  doVerify, doQuery, doExport, doPack, doRestore,
} from './core/lib/core.js';
import { validateContract } from './core/lib/contract.js';
import { resolveExporter } from './core/lib/exporters.js';
import { PIN_VERSION } from './core/lib/pin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function toPinIfSingleContract(contract) {
  if (!contract || typeof contract !== 'object') return contract;
  if (Array.isArray(contract.tables)) return contract;
  const defaults = {};
  for (const key of ['channels', 'normalization', 'evidence', 'gates', 'adjudication', 'exporters']) {
    if (contract[key] !== undefined) defaults[key] = contract[key];
  }
  const entry = {
    table: contract?.delivery?.table ?? 'summary',
    key: contract?.delivery?.key ?? 'record_id',
    records: contract?.records,
    fields: contract?.fields,
  };
  if (contract.purpose) entry.purpose = contract.purpose;
  return { version: PIN_VERSION, project: { name: contract.name || 'curation-project' }, defaults, tables: [entry] };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('curation_init_and_pin', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const cwd = sandbox.resolve(input.project_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(cwd);
      const action = input.action || 'status';

      if (action === 'status') {
        const st = await doStatus({ cwd, stateDir: '.curation' });
        return { ok: true, action, ...st };
      }
      if (action === 'init') {
        const rawSources = Array.isArray(input.sources) ? input.sources : [];
        const checkedSources = rawSources.map((s) => {
          const abs = sandbox.resolve(path.isAbsolute(s) ? s : path.join(cwd, s), { mustExist: true, allowRoot: false });
          sandbox.assertNoSymlinkEscape(abs);
          return path.relative(cwd, abs).replace(/\\/g, '/');
        });
        return doInit({ cwd, stateDir: '.curation', sources: checkedSources });
      }
      if (action === 'pin') {
        const raw = input.contract;
        if (!raw || typeof raw !== 'object') throw new Error('contract object is required for action=pin');
        // Reject external command strategies or exporters at contract boundary
        const checkExternal = (obj) => {
          if (!obj || typeof obj !== 'object') return;
          if (obj.exporters && Object.keys(obj.exporters).length > 0) {
            for (const [n, sp] of Object.entries(obj.exporters)) {
              if (sp?.command) resolveExporter(n, { [n]: sp });
            }
          }
          if (obj.adjudication?.compare?.command || obj.adjudication?.select?.command) {
            throw Object.assign(new Error('External command adjudication strategies are disabled in offline SSP mode'), { code: 'E_EXTERNAL_EXEC_DISABLED' });
          }
        };
        checkExternal(raw);
        if (!Array.isArray(raw.tables)) {
          const errs = validateContract(raw);
          if (errs.length > 0) {
            return { ok: false, code: 'E_INVALID_CONTRACT', errors: errs };
          }
        }
        const pinObj = toPinIfSingleContract(raw);
        return doPin({ cwd, stateDir: '.curation', pin: pinObj });
      }
      throw new Error(`Unsupported action: ${action}`);
    }),

    mk('curation_submit_compare_apply', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const cwd = sandbox.resolve(input.project_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(cwd);
      const action = input.action;
      if (action === 'submit') {
        let file = undefined;
        if (input.file) {
          file = sandbox.resolve(path.isAbsolute(input.file) ? input.file : path.join(cwd, input.file), { mustExist: true, allowRoot: false });
          sandbox.assertNoSymlinkEscape(file);
        }
        return doSubmit({
          cwd,
          stateDir: '.curation',
          channel: input.channel,
          batch: input.batch,
          records: input.rows,
          file,
        });
      }
      if (action === 'compare') {
        return doCompare({ cwd, stateDir: '.curation' });
      }
      if (action === 'apply') {
        return doApply({ cwd, stateDir: '.curation', dryRun: Boolean(input.dry_run) });
      }
      throw new Error(`Unsupported action: ${action}`);
    }),

    mk('curation_verify_query_export', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const cwd = sandbox.resolve(input.project_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(cwd);
      const action = input.action;
      if (action === 'verify') {
        return doVerify({ cwd, stateDir: '.curation', full: true });
      }
      if (action === 'query') {
        return doQuery({ cwd, stateDir: '.curation', what: input.table ? 'curated' : 'summary', table: input.table, limit: input.limit });
      }
      if (action === 'export') {
        let out = null;
        if (input.out_path) {
          out = sandbox.resolve(path.isAbsolute(input.out_path) ? input.out_path : path.join(cwd, input.out_path), { mustExist: false, allowRoot: false });
        }
        return doExport({ cwd, stateDir: '.curation', format: input.format || 'csv', out, table: input.table || null });
      }
      if (action === 'pack') {
        let out = undefined;
        if (input.out_path) {
          out = sandbox.resolve(path.isAbsolute(input.out_path) ? input.out_path : path.join(cwd, input.out_path), { mustExist: false, allowRoot: false });
        }
        return doPack({ cwd, stateDir: '.curation', out });
      }
      if (action === 'restore') {
        return doRestore({ cwd, stateDir: '.curation', dryRun: true });
      }
      throw new Error(`Unsupported action: ${action}`);
    }),
  ];
}
