/**
 * SSP Service Adapter for ssp-cap-gbt1526-flowchart-svg
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPageSVG,
  DEFAULT_OPTIONS,
  describeGraph,
  extractDiagrams,
  planPages,
  renderDiagram,
} from './core/engine.js';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const UNSUPPORTED_DIAGRAM_RE = /^\s*(sequenceDiagram|gantt|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|pie|mindmap|timeline|gitGraph|quadrantChart|sankey-beta|xychart-beta)\b/im;

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];

  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(args, { sandbox }) {
        let code = typeof args?.source === 'string' ? args.source : '';
        let caption = null;

        if (args?.input_path) {
          const resolved = sandbox.resolve(args.input_path, { mustExist: true, allowRoot: true });
          if (fs.statSync(resolved).isDirectory()) {
            const files = fs.readdirSync(resolved).filter((f) => /\.(mmd|mermaid|md|txt)$/i.test(f));
            if (files.length === 0) {
              return {
                svg: '',
                pages: [],
                node_count: 0,
                edge_count: 0,
                self_check: { ok: true, warnings: [] },
                note: 'No Mermaid flowchart files found in directory.',
              };
            }
            const raw = fs.readFileSync(path.join(resolved, files[0]), 'utf8');
            const extracted = extractDiagrams(raw, files[0]);
            if (extracted.length > 0) {
              code = extracted[0].code;
              caption = extracted[0].caption;
            } else {
              code = raw;
            }
          } else {
            const raw = fs.readFileSync(resolved, 'utf8');
            const extracted = extractDiagrams(raw, path.basename(resolved));
            if (extracted.length > 0) {
              code = extracted[0].code;
              caption = extracted[0].caption;
            } else {
              code = raw;
            }
          }
        }

        const trimmed = String(code || '').trim();
        if (!trimmed) {
          throw new Error('Empty Mermaid flowchart source.');
        }
        if (UNSUPPORTED_DIAGRAM_RE.test(trimmed)) {
          throw new Error(`Unsupported Mermaid diagram type for GB/T 1526 flowchart renderer: ${trimmed.split(/\s+/)[0]}`);
        }
        if (!/^\s*(flowchart|graph)\s+(TD|TB|LR|BT|RL)\b/im.test(trimmed)) {
          throw new Error('Invalid Mermaid flowchart syntax: expected leading "flowchart TD|LR|BT|RL" or "graph TD|LR|BT|RL" declaration.');
        }

        const san = sanitizeUntrustedText(trimmed, { field: 'mermaid_source', maxLength: 200000 });
        const paperRaw = String(args?.paper || 'none').toLowerCase();
        const opts = {
          ...DEFAULT_OPTIONS,
          paper: paperRaw,
          font: args?.font || DEFAULT_OPTIONS.font,
          fontSize: args?.font_size ? Number(args.font_size) : DEFAULT_OPTIONS.fontSize,
        };

        const rendered = renderDiagram(trimmed, opts, { title: caption });
        if (!rendered || !rendered.res?.svg) {
          throw new Error('Flowchart contains no renderable nodes.');
        }

        let pages = [];
        if (paperRaw !== 'none') {
          const plan = planPages(rendered.g, rendered.layout, opts);
          if (plan && Array.isArray(plan.pages)) {
            pages = plan.pages.map((_p, idx) => buildPageSVG(rendered.g, rendered.layout, plan, idx, opts, { title: caption }).svg);
          }
        }

        let outRel = null;
        if (args?.out_svg_path) {
          const dst = sandbox.resolve(args.out_svg_path, { mustExist: false, allowRoot: false });
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, rendered.res.svg, 'utf8');
          outRel = sandbox.toRelative(dst);
        }

        return {
          svg: rendered.res.svg,
          pages,
          node_count: rendered.g.nodes.size,
          edge_count: rendered.g.edges.length,
          summary_zh: describeGraph(rendered.g),
          self_check: {
            ok: (rendered.warns || []).length === 0,
            warnings: rendered.warns || [],
          },
          out_svg_path: outRel || undefined,
          prompt_injection_flags: san.flags,
        };
      },
    },
  ];
}
