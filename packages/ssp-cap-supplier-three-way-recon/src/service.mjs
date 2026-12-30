/**
 * SSP Service Adapter for ssp-cap-supplier-three-way-recon
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { loadConfig } from './core/config.js';
import { exportRun } from './core/export.js';
import { readDatasetFile, SUPPORTED_EXTENSIONS } from './core/import.js';
import { reconcile } from './core/matcher.js';
import { decideException, getRun, listRuns, makeRunId, markChecked, saveDataset, saveRun } from './core/store.js';
import { deepMerge, nowIso } from './core/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function assertSafeRunId(runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(runId)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid run_id: ${JSON.stringify(runId)}`);
  }
  return runId;
}

function scanPromptInjectionFlags(datasets, sandbox) {
  const flags = [];
  for (const kind of ['po', 'delivery', 'invoice']) {
    for (const row of datasets[kind] || []) {
      for (const field of ['supplier', 'item', 'docNo', 'poRef']) {
        if (typeof row[field] === 'string' && row[field].length > 0) {
          const r = sandbox.sanitizeUntrustedText(row[field], { field: `${kind}.${field}` });
          if (r.flagged) flags.push(...r.flags);
        }
      }
    }
  }
  return flags;
}

function findKindFileInDir(dirPath, prefixes) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).filter((e) => !e.isDirectory());
  for (const prefix of prefixes) {
    for (const ext of SUPPORTED_EXTENSIONS) {
      const hit = entries.find((e) => e.name.toLowerCase() === `${prefix}${ext}`);
      if (hit) return path.join(dirPath, hit.name);
    }
  }
  return null;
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
    mkTool('reconcile_supplier_three_way', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      let poAbs = null;
      let deliveryAbs = null;
      let invoiceAbs = null;

      if (typeof input.workspace_dir === 'string' && input.workspace_dir.trim() !== '') {
        const ws = sandbox.resolve(input.workspace_dir, { mustExist: true, allowRoot: true });
        const st = fs.statSync(ws);
        if (!st.isDirectory()) {
          throw new Error(`workspace_dir must be a directory: ${input.workspace_dir}`);
        }
        poAbs = findKindFileInDir(ws, ['po', 'purchase_order', 'orders']);
        deliveryAbs = findKindFileInDir(ws, ['delivery', 'deliveries', 'dn', 'receipt']);
        invoiceAbs = findKindFileInDir(ws, ['invoice', 'invoices', 'inv']);
        if (!poAbs && !deliveryAbs && !invoiceAbs && !input.po_file && !input.delivery_file && !input.invoice_file) {
          return {
            directory: sandbox.toRelative(ws),
            run_id: null,
            summary: {
              poRows: 0,
              deliveryRows: 0,
              invoiceRows: 0,
              groups: 0,
              matchedGroups: 0,
              exceptionGroups: 0,
              exceptionItems: 0,
              checkedGroups: 0,
              amounts: { po: 0, delivery: 0, invoice: 0 },
            },
            groups: [],
            exceptions: [],
            prompt_injection_flags: [],
          };
        }
      }

      if (typeof input.po_file === 'string' && input.po_file.trim() !== '') {
        poAbs = sandbox.resolve(input.po_file, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(poAbs);
      }
      if (typeof input.delivery_file === 'string' && input.delivery_file.trim() !== '') {
        deliveryAbs = sandbox.resolve(input.delivery_file, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(deliveryAbs);
      }
      if (typeof input.invoice_file === 'string' && input.invoice_file.trim() !== '') {
        invoiceAbs = sandbox.resolve(input.invoice_file, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(invoiceAbs);
      }

      if (!poAbs && !deliveryAbs && !invoiceAbs) {
        throw new Error('At least one of po_file, delivery_file, invoice_file (or workspace_dir) is required.');
      }

      const baseConfig = loadConfig(dataDir);
      const config = input.config_override ? deepMerge(baseConfig, input.config_override) : baseConfig;

      const datasets = { po: [], delivery: [], invoice: [] };
      if (poAbs) {
        sandbox.assertNoSymlinkEscape(poAbs);
        const ds = await readDatasetFile(poAbs, 'po', config);
        saveDataset(dataDir, 'po', ds, 'replace');
        datasets.po = ds.records;
      }
      if (deliveryAbs) {
        sandbox.assertNoSymlinkEscape(deliveryAbs);
        const ds = await readDatasetFile(deliveryAbs, 'delivery', config);
        saveDataset(dataDir, 'delivery', ds, 'replace');
        datasets.delivery = ds.records;
      }
      if (invoiceAbs) {
        sandbox.assertNoSymlinkEscape(invoiceAbs);
        const ds = await readDatasetFile(invoiceAbs, 'invoice', config);
        saveDataset(dataDir, 'invoice', ds, 'replace');
        datasets.invoice = ds.records;
      }

      const recon = reconcile(datasets, config);
      const run = {
        id: makeRunId(),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        config,
        stats: recon.stats,
        groups: recon.groups,
      };
      saveRun(dataDir, run);

      let exportsRel = null;
      if (typeof input.export_dir === 'string' && input.export_dir.trim() !== '') {
        const outAbs = sandbox.resolve(input.export_dir, { mustExist: false, allowRoot: true });
        const exp = exportRun(dataDir, run, outAbs);
        exportsRel = {
          exception_csv: sandbox.toRelative(exp.files.exceptionCsv),
          matched_csv: sandbox.toRelative(exp.files.matchedCsv),
          report_md: sandbox.toRelative(exp.files.report),
          counts: exp.counts,
        };
      }

      const promptFlags = scanPromptInjectionFlags(datasets, sandbox);

      return {
        run_id: run.id,
        summary: recon.stats,
        groups: recon.groups,
        exceptions: recon.exceptions,
        ...(exportsRel ? { exports: exportsRel } : {}),
        prompt_injection_flags: promptFlags,
      };
    }),

    mkTool('decide_recon_exception', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = input.action;
      if (action === 'list_runs') {
        const runs = listRuns(dataDir, Number(input.limit || 20)).map((r) => ({
          id: r.id,
          createdAt: r.createdAt,
          stats: r.stats,
        }));
        return { ok: true, data: { runs } };
      }

      if (action === 'get_run') {
        const runId = assertSafeRunId(input.run_id);
        const run = getRun(dataDir, runId);
        return { ok: true, data: run };
      }

      if (action === 'decide_exception') {
        const runId = assertSafeRunId(input.run_id);
        const decision = input.decision;
        const note = input.note || '';
        if (input.exception_id) {
          const res = decideException(dataDir, runId, String(input.exception_id), decision, note);
          return { ok: true, data: res };
        }
        if (input.group_id) {
          const run = getRun(dataDir, runId);
          const group = run.groups.find((g) => g.id === input.group_id);
          if (!group) {
            const err = new Error(`对账单元不存在: ${input.group_id}`);
            err.code = 'E_GROUP_NOT_FOUND';
            throw err;
          }
          const decided = [];
          for (const ex of group.exceptions) {
            decided.push(decideException(dataDir, runId, ex.id, decision, note));
          }
          return { ok: true, data: { runId, groupId: input.group_id, decided } };
        }
        throw new Error('decide_exception requires exception_id or group_id');
      }

      if (action === 'mark_checked') {
        const runId = assertSafeRunId(input.run_id);
        const res = markChecked(dataDir, runId, {
          all: Boolean(input.all || !input.group_id),
          groupIds: input.group_id ? [String(input.group_id)] : [],
        });
        return { ok: true, data: res };
      }

      throw new Error(`Unsupported action: ${String(action)}`);
    }),
  ];
}
