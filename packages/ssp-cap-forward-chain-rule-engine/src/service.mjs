/**
 * SSP Service Adapter for ssp-cap-forward-chain-rule-engine
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const ATOMS_SRC = fs.readFileSync(path.join(__dirname, 'core/atoms.js'), 'utf8');
const ENGINE_SRC = fs.readFileSync(path.join(__dirname, 'core/chain_engine.js'), 'utf8');
const IR_SRC = fs.readFileSync(path.join(__dirname, 'core/ir.js'), 'utf8');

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

const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizePlainValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(sanitizePlainValue);
  const out = {};
  for (const k of Object.keys(v)) {
    if (POISON_KEYS.has(k)) continue;
    out[k] = sanitizePlainValue(v[k]);
  }
  return out;
}

function createIsolatedRuntime() {
  const ctxObj = Object.create(null);
  ctxObj.window = ctxObj;
  ctxObj.self = ctxObj;
  ctxObj.globalThis = ctxObj;
  const ctx = vm.createContext(ctxObj, { codeGeneration: { strings: true, wasm: false } });
  vm.runInContext(ATOMS_SRC, ctx, { filename: 'atoms.js', timeout: 5000 });
  vm.runInContext(ENGINE_SRC, ctx, { filename: 'chain_engine.js', timeout: 5000 });
  vm.runInContext(IR_SRC, ctx, { filename: 'ir.js', timeout: 5000 });
  return {
    ctx,
    atoms: ctx.__ATOMS__ || [],
    engine: ctx.ForwardChainEngine,
    ir: ctx.SymbAI_IR,
  };
}

let cachedAtomCatalog = null;
function getAtomCatalog() {
  if (!cachedAtomCatalog) {
    const rt = createIsolatedRuntime();
    cachedAtomCatalog = rt.atoms.map((a) => ({
      id: a.id,
      category: a.category || '',
      name_cn: a.name_cn || '',
      description: a.description || '',
      params: a.port?.params || a.placeholders || [],
      output: a.port?.output || 'result',
    }));
  }
  return cachedAtomCatalog;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('list_rule_engine_atoms', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      let list = getAtomCatalog();
      if (typeof args?.category === 'string' && args.category.trim()) {
        const cat = args.category.trim().toLowerCase();
        list = list.filter((a) => a.category.toLowerCase().includes(cat));
      }
      if (typeof args?.search === 'string' && args.search.trim()) {
        const q = args.search.trim().toLowerCase();
        list = list.filter((a) =>
          a.id.toLowerCase().includes(q) || a.name_cn.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)
        );
      }
      return { total_atoms: getAtomCatalog().length, matched_count: list.length, atoms: list };
    }),

    mkTool('evaluate_forward_chain_rules', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || !args.ir || typeof args.ir !== 'object') {
        const err = new Error('Missing required object parameter: ir');
        err.code = 'E_INVALID_IR';
        throw err;
      }
      const maxStepsRaw = args.max_steps === undefined ? 100 : Number(args.max_steps);
      if (!Number.isInteger(maxStepsRaw) || maxStepsRaw < 1 || maxStepsRaw > 10000) {
        const err = new Error('max_steps must be an integer between 1 and 10000');
        err.code = 'E_INVALID_INPUT';
        throw err;
      }
      const safeIr = sanitizePlainValue(args.ir);
      const safeFacts = sanitizePlainValue(args.facts ?? {});

      // Build fresh isolated VM per evaluation to prevent cross-call state contamination
      const rt = createIsolatedRuntime();
      const builtinIds = new Set(rt.atoms.map((a) => a.id));
      const customIds = new Set(Object.keys(safeIr.atoms || {}));

      // Pre-validate referenced atom_ids fail-closed
      for (const rule of (safeIr.rules || [])) {
        for (const act of (rule.actions || [])) {
          if (act && act.type === 'atom') {
            const aid = act.atom_id || act.atom;
            if (!aid || (!builtinIds.has(aid) && !customIds.has(aid))) {
              return {
                ok: false,
                error: { code: 'E_UNKNOWN_ATOM', message: `Unknown atom_id referenced in rule ${rule.rule_id || '?'}: ${String(aid)}` },
                final_state: null,
                steps: [],
              };
            }
          }
        }
      }

      const lgPayload = {
        $schema: 'SymbAI.LogicGroup/v2',
        schema_version: 2,
        logic_group: safeIr.logic_group || 'inline_ruleset',
        rules: safeIr.rules || [],
        atoms: safeIr.atoms || {},
        ...safeIr,
      };
      const res = rt.ir.runRecord(lgPayload, safeFacts, { max_iter: maxStepsRaw });

      // Check for step-level errors or non-finite numbers (e.g. division by zero)
      const stepErrors = [];
      for (const st of (res.steps || [])) {
        if (Array.isArray(st.errors) && st.errors.length > 0) stepErrors.push(...st.errors);
      }
      for (const ev of (res.events || [])) {
        if (ev.kind === 'action_error' || ev.kind === 'condition_error') {
          stepErrors.push(ev.error || ev.message || ev.kind);
        }
      }
      const nonFiniteFields = [];
      if (res.final_state && typeof res.final_state === 'object') {
        for (const [k, v] of Object.entries(res.final_state)) {
          if (typeof v === 'number' && !Number.isFinite(v)) nonFiniteFields.push(k);
        }
      }
      if (stepErrors.length > 0 || nonFiniteFields.length > 0) {
        return {
          ok: false,
          error: {
            code: nonFiniteFields.length > 0 ? 'E_ARITHMETIC_NON_FINITE' : 'E_RULE_EXECUTION_ERROR',
            message: stepErrors.length > 0 ? stepErrors.join('; ') : `Non-finite arithmetic result in fields: ${nonFiniteFields.join(', ')}`,
          },
          iterations: res.iterations,
          fires: res.fires,
          stopped_reason: res.stopped_reason,
          steps: res.steps,
        };
      }
      return {
        ok: res.ok !== false,
        final_state: JSON.parse(JSON.stringify(res.final_state ?? {})),
        iterations: res.iterations,
        fires: res.fires,
        stopped_reason: res.stopped_reason,
        steps: JSON.parse(JSON.stringify(res.steps ?? [])),
        error: res.error || null,
      };
    }),
  ];
}
