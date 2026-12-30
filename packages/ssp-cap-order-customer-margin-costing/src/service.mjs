/**
 * SSP Service Adapter for ssp-cap-order-customer-margin-costing
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { parseLaborRows, parseMaterialRows, parseOrderRows } from './core/importer.js';
import { buildMarginReport } from './core/report.js';
import { MarginStore } from './core/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolveCsvSandboxed(userPath, sandbox) {
  if (typeof userPath !== 'string' || !userPath.trim()) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'CSV path must be a non-empty string.');
  }
  const trimmed = userPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory path forbidden: ${trimmed}`);
  }
  return sandbox.resolve(trimmed, { mustExist: true, allowRoot: false });
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder|csv)$/i.test(k)) {
      if (v.trim().startsWith('~')) {
        throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory path forbidden: ${v}`);
      }
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('margin_import_tables', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const store = await new MarginStore(path.join(dataDir, 'margin_store')).load();
      const summary = {};
      if (args?.orders_csv) {
        const abs = resolveCsvSandboxed(args.orders_csv, sandbox);
        const parsed = parseOrderRows(fs.readFileSync(abs, 'utf8'));
        summary.orders = await store.upsertOrders(parsed.orders);
        if (parsed.products?.length) summary.products = await store.upsertProducts(parsed.products);
      }
      if (args?.materials_csv) {
        const abs = resolveCsvSandboxed(args.materials_csv, sandbox);
        const parsed = parseMaterialRows(fs.readFileSync(abs, 'utf8'));
        summary.materials = await store.addMaterials(parsed.materials || parsed);
      }
      if (args?.labor_csv) {
        const abs = resolveCsvSandboxed(args.labor_csv, sandbox);
        const parsed = parseLaborRows(fs.readFileSync(abs, 'utf8'));
        summary.labor = await store.addLabor(parsed.labor || parsed);
      }
      return {
        ok: true,
        imported: summary,
        store_stats: store.stats(),
      };
    }),

    mkTool('margin_compute_report', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const store = await new MarginStore(path.join(dataDir, 'margin_store')).load();
      const targetMargin = args?.target_margin_pct !== undefined
        ? (Number(args.target_margin_pct) > 1 ? Number(args.target_margin_pct) / 100 : Number(args.target_margin_pct))
        : undefined;
      const report = buildMarginReport(store, {
        targetMargin,
        customer: args?.customer,
      });
      if (args?.order_id) {
        const key = String(args.order_id).trim().toLowerCase();
        report.selected_order = (report.orders || []).find((m) => String(m.order?.orderId || '').trim().toLowerCase() === key) || null;
      }
      return report;
    }),
  ];
}
