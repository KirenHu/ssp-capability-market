/**
 * SSP Service Adapter for ssp-cap-eda-schematic-pcb
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as eng from './core/dist/engine/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function loadDesignFromArgs(args, sandbox) {
  if (args.design_json) {
    return eng.parseDesign(typeof args.design_json === 'string' ? args.design_json : JSON.stringify(args.design_json));
  }
  if (args.design_path) {
    const abs = sandbox.resolve(args.design_path, { mustExist: true, allowRoot: false });
    return eng.parseDesign(fs.readFileSync(abs, 'utf8'));
  }
  throw new Error('Either design_json or design_path is required.');
}

function applyOps(design, ops = []) {
  let current = design;
  for (const op of ops) {
    if (op.op === 'add_part') {
      const r = eng.addPart(current, op);
      current = r.design || r;
    } else if (op.op === 'connect_pins') {
      const r = eng.connectPins(current, op.from, op.to);
      current = r.design || r;
    } else if (op.op === 'add_wire') {
      const r = eng.addWire(current, op.points);
      current = r.design || r;
    } else if (op.op === 'add_label') {
      const r = eng.addLabel(current, op);
      current = r.design || r;
    } else if (op.op === 'set_value') {
      const r = eng.setPartValue(current, op.ref, op.value);
      current = r.design || r;
    }
  }
  return current;
}

function writeOutIfRequested(outPath, content, sandbox) {
  if (!outPath) return undefined;
  const dst = sandbox.resolve(outPath, { mustExist: false, allowRoot: false });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, content, 'utf8');
  return sandbox.toRelative(dst);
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
    mk('schematic_build_and_verify', async (args, { sandbox }) => {
      const action = args?.action || 'library';
      if (args?.design_path) {
        const resolved = sandbox.resolve(args.design_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(resolved).isDirectory() && action === 'library') {
          return { ok: true, symbols: eng.symbolNames(), library: eng.describeLibrary() };
        }
      }
      if (action === 'library') {
        return { ok: true, symbols: eng.symbolNames(), library: eng.describeLibrary() };
      }
      if (action === 'new') {
        let design = eng.createDesign({ title: args.title || 'SSP Schematic' });
        if (Array.isArray(args.ops) && args.ops.length > 0) design = applyOps(design, args.ops);
        const outRel = writeOutIfRequested(args.out_path, eng.serializeDesign(design), sandbox);
        return { ok: true, design, out_path: outRel };
      }
      let design = loadDesignFromArgs(args, sandbox);
      if (Array.isArray(args.ops) && args.ops.length > 0) design = applyOps(design, args.ops);

      if (action === 'import') {
        const outRel = writeOutIfRequested(args.out_path, eng.serializeDesign(design), sandbox);
        return { ok: true, design, summary: eng.summarizeDesign(design), out_path: outRel };
      }
      if (action === 'check_erc') {
        const erc = eng.checkDesign(design);
        return { ok: true, erc, text: eng.formatCheck(erc) };
      }
      if (action === 'review') {
        return { ok: true, review: eng.reviewDesign(design) };
      }
      if (action === 'netlist') {
        const netlist = eng.deriveNetlist(design);
        return { ok: true, netlist, text: eng.formatNetlist(netlist) };
      }
      if (action === 'bom') {
        const bom = eng.buildBom(design);
        const bomCsv = eng.bomToCsv(bom);
        const outRel = writeOutIfRequested(args.out_path, bomCsv, sandbox);
        return { ok: true, bom, bom_csv: bomCsv, out_path: outRel };
      }
      if (action === 'render_svg') {
        const svg = eng.renderSvg(design);
        const outRel = writeOutIfRequested(args.out_path, svg, sandbox);
        return { ok: true, svg, out_path: outRel };
      }
      if (action === 'export_edif') {
        const edif = eng.exportEdif(design);
        const outRel = writeOutIfRequested(args.out_path, edif, sandbox);
        return { ok: true, edif, out_path: outRel };
      }
      if (action === 'diff') {
        if (!args.baseline_path) throw new Error('baseline_path required for diff');
        const baseAbs = sandbox.resolve(args.baseline_path, { mustExist: true, allowRoot: false });
        const baseline = eng.parseDesign(fs.readFileSync(baseAbs, 'utf8'));
        return { ok: true, diff: eng.diffDesigns(baseline, design) };
      }
      throw new Error(`Unsupported action: ${action}`);
    }),

    mk('simulate_digital_circuit', async (args, { sandbox }) => {
      const design = loadDesignFromArgs(args, sandbox);
      if (args.mode === 'combinational') {
        const res = eng.simulate(design, { inputs: args.inputs || {} });
        return { ok: true, result: res };
      }
      if (args.mode === 'clocked') {
        const cycles = args.cycles === undefined ? 10 : Number(args.cycles);
        if (!Number.isInteger(cycles) || cycles < 1 || cycles > eng.MAX_CLOCKED_CYCLES) {
          throw new Error(`cycles must be an integer between 1 and ${eng.MAX_CLOCKED_CYCLES} (got ${args.cycles})`);
        }
        const res = eng.simulateClocked(design, { cycles, inputs: args.inputs || {} });
        return { ok: true, result: res };
      }
      if (args.mode === 'testbench') {
        if (!args.testbench) throw new Error('testbench specification required');
        const tb = eng.parseTestbench(typeof args.testbench === 'string' ? args.testbench : JSON.stringify(args.testbench));
        const res = eng.runTestbench(design, tb);
        return { ok: true, result: res };
      }
      throw new Error(`Unsupported simulation mode: ${args.mode}`);
    }),

    mk('pcb_layout_route_drc', async (args, { sandbox }) => {
      let pcb;
      if (args.action === 'from_design') {
        const design = loadDesignFromArgs(args, sandbox);
        const res = eng.pcbFromDesign(design);
        pcb = res.pcb || res;
        const outRel = writeOutIfRequested(args.out_path, eng.serializePcb(pcb), sandbox);
        return { ok: true, pcb, out_path: outRel };
      }
      if (args.pcb_json) {
        pcb = eng.parsePcb(typeof args.pcb_json === 'string' ? args.pcb_json : JSON.stringify(args.pcb_json));
      } else {
        const design = loadDesignFromArgs(args, sandbox);
        const res = eng.pcbFromDesign(design);
        pcb = res.pcb || res;
      }
      if (args.action === 'route_all') {
        const routed = eng.routeAllPcb(pcb);
        const finalPcb = routed.pcb || routed;
        const outRel = writeOutIfRequested(args.out_path, eng.serializePcb(finalPcb), sandbox);
        return { ok: true, pcb: finalPcb, route_summary: routed.summary || routed.routed, out_path: outRel };
      }
      if (args.action === 'check_drc') {
        return { ok: true, drc: eng.checkPcb(pcb) };
      }
      if (args.action === 'ratsnest') {
        return { ok: true, connectivity: eng.analyzePcbConnectivity(pcb) };
      }
      if (args.action === 'render_svg') {
        const svg = eng.renderPcbSvg(pcb);
        const outRel = writeOutIfRequested(args.out_path, svg, sandbox);
        return { ok: true, svg, out_path: outRel };
      }
      throw new Error(`Unsupported PCB action: ${args.action}`);
    }),
  ];
}
