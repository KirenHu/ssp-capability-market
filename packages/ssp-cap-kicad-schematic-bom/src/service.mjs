/**
 * SSP Service Adapter for ssp-cap-kicad-schematic-bom
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchematic } from './core/entry.js';
import { toBomCsv, toKicadNetlist } from './core/export.js';
import { loadDesign } from './core/hierarchy.js';
import { renderSvg } from './core/svg.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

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

function loadSandboxedModel(schematicPath, hierarchical, sandbox) {
  const abs = sandbox.resolve(schematicPath, { mustExist: true, allowRoot: true });
  if (fs.statSync(abs).isDirectory()) {
    const files = fs.readdirSync(abs).filter((f) => /\.(kicad_sch|sch)$/i.test(f));
    return { directoryProbe: { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files } };
  }
  const resolveSheetPath = (parentDir, sheetFile) => {
    const candidate = path.resolve(parentDir, sheetFile);
    return sandbox.resolve(candidate, { mustExist: false, allowRoot: false });
  };
  const model = hierarchical
    ? loadDesign(abs, { resolveSheetPath })
    : loadSchematic(abs);
  return { abs, model };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('kicad_parse_and_netlist', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.schematic_path !== 'string') {
        throw new Error('Missing required string parameter: schematic_path');
      }
      const loaded = loadSandboxedModel(args.schematic_path, args.hierarchical !== false, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const { abs, model } = loaded;
      const netlist = toKicadNetlist(model, { tool: 'kicad-schematic-bom' });
      let outNet = null;
      if (args.out_netlist_path) {
        const absOut = sandbox.resolve(args.out_netlist_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, netlist, 'utf8');
        outNet = sandbox.toRelative(absOut);
      }
      return {
        schematic_path: sandbox.toRelative(abs),
        component_count: (model.components || []).length,
        net_count: (model.nets || []).length,
        problem_count: (model.problems || []).length,
        problems: model.problems || [],
        components: (model.components || []).map((c) => ({ reference: c.reference, value: c.value, footprint: c.footprint, dnp: Boolean(c.dnp) })),
        nets: (model.nets || []).map((n) => ({ name: n.name, pin_count: (n.pins || []).length })),
        out_netlist_path: outNet,
        netlist: outNet ? undefined : netlist,
      };
    }),

    mkTool('kicad_export_bom_csv', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.schematic_path !== 'string') {
        throw new Error('Missing required string parameter: schematic_path');
      }
      const loaded = loadSandboxedModel(args.schematic_path, true, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const csv = toBomCsv(loaded.model);
      let outCsv = null;
      if (args.out_csv_path) {
        const absOut = sandbox.resolve(args.out_csv_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, csv, 'utf8');
        outCsv = sandbox.toRelative(absOut);
      }
      return {
        schematic_path: sandbox.toRelative(loaded.abs),
        row_count: Math.max(0, csv.trim().split(/\r?\n/).length - 1),
        out_csv_path: outCsv,
        csv: outCsv ? undefined : csv,
      };
    }),

    mkTool('kicad_render_svg', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.schematic_path !== 'string') {
        throw new Error('Missing required string parameter: schematic_path');
      }
      const loaded = loadSandboxedModel(args.schematic_path, false, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const svg = renderSvg(loaded.model);
      let outSvg = null;
      if (args.out_svg_path) {
        const absOut = sandbox.resolve(args.out_svg_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, svg, 'utf8');
        outSvg = sandbox.toRelative(absOut);
      }
      return {
        schematic_path: sandbox.toRelative(loaded.abs),
        size_bytes: Buffer.byteLength(svg, 'utf8'),
        out_svg_path: outSvg,
        svg: outSvg ? undefined : svg,
      };
    }),
  ];
}
