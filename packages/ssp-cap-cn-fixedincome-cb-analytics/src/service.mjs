import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SEED_PATH,
  loadSeed,
  cbAnalytics,
  cbLookup,
  cbScreen,
  bondYTM,
  bondMetrics,
  bondCashflow,
} from './core/fixedincome-mcp-server.mjs';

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

function resolveSeedPath(input, sandbox) {
  if (!input.seed_path) return DEFAULT_SEED_PATH;
  const abs = sandbox.resolve(input.seed_path, { mustExist: true, allowRoot: true });
  sandbox.assertNoSymlinkEscape(abs);
  if (fs.statSync(abs).isDirectory()) return DEFAULT_SEED_PATH;
  return abs;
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
    mk('cb_analytics', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const seedPath = resolveSeedPath(input, sandbox);
      if (input.code == null && input.stock_price == null && input.conversion_price == null) {
        const seed = loadSeed(seedPath);
        return { ok: true, mode: 'seed_info', as_of: seed.as_of, seed_count: (seed.items || []).length };
      }
      return { ok: true, ...cbAnalytics(input, seedPath) };
    }),

    mk('cb_lookup_and_screen', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const seedPath = resolveSeedPath(input, sandbox);
      const action = input.action || 'screen';
      if (action === 'lookup') return { ok: true, ...cbLookup(input, seedPath) };
      if (action === 'screen') return { ok: true, ...cbScreen(input, seedPath) };
      throw new Error(`Unsupported action: ${action}`);
    }),

    mk('bond_ytm_and_risk_metrics', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const action = input.action;
      if (action === 'ytm') return { ok: true, ...bondYTM(input) };
      if (action === 'metrics') return { ok: true, ...bondMetrics(input) };
      if (action === 'cashflow') return { ok: true, ...bondCashflow(input) };
      throw new Error(`Unsupported action: ${action}`);
    }),
  ];
}
