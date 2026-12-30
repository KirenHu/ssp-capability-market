import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compilePlate, assertSafeSvgMarkup, sha256Hex, PlateCompileError } from './core/lib/core.mjs';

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

function validateSpecHardening(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new PlateCompileError('PLATES_INVALID_SPEC', 'spec must be a plain object');
  }
  if (spec.kind === 'chart') {
    if (!Array.isArray(spec.series) || spec.series.length === 0) {
      throw new PlateCompileError('PLATES_INVALID_SPEC', 'chart series must be a non-empty array');
    }
    for (const s of spec.series) {
      if (typeof s === 'object' && s !== null && Array.isArray(s.values)) {
        for (const v of s.values) {
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            throw new PlateCompileError('PLATES_INVALID_SPEC', `Non-finite chart series value rejected: ${String(v)}`);
          }
        }
      }
    }
  }
}

function checkSvgSecurity(svg) {
  assertSafeSvgMarkup(svg);
  const violations = [];
  if (/<\s*script\b/i.test(svg)) violations.push('FORBIDDEN_SCRIPT_TAG');
  if (/<[a-zA-Z][^>]*\s+on[a-z]+\s*=/i.test(svg)) violations.push('FORBIDDEN_EVENT_HANDLER_ATTR');
  if (/javascript\s*:/i.test(svg)) violations.push('FORBIDDEN_JAVASCRIPT_URI');
  if (/\bNaN\b/.test(svg)) violations.push('NON_FINITE_SVG_COORDINATE');
  return { safe: violations.length === 0, violations };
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
    mk('compile_vector_plate', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (!input.spec) {
        return { ok: true, empty: true, message: 'No plate spec provided.' };
      }
      validateSpecHardening(input.spec);
      const compiled = compilePlate(input.spec);
      const sec = checkSvgSecurity(compiled.svg);
      if (!sec.safe) {
        throw new PlateCompileError('PLATES_UNSAFE_SVG', `Compiled SVG failed safety audit: ${sec.violations.join(', ')}`);
      }
      const sha256 = sha256Hex(compiled.svg);
      let exportedPath = null;
      if (typeof input.out_svg_path === 'string' && input.out_svg_path.trim() && input.out_svg_path.trim() !== '.') {
        const outAbs = sandbox.resolve(input.out_svg_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, compiled.svg, 'utf8');
        exportedPath = sandbox.toRelative(outAbs);
      }
      return {
        ok: true,
        kind: input.spec.kind,
        widthPx: compiled.widthPx,
        heightPx: compiled.heightPx,
        sha256,
        svg: compiled.svg,
        out_svg_path: exportedPath,
      };
    }),

    mk('audit_svg_safety', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      let svgText = typeof input.svg_text === 'string' ? input.svg_text : '';
      if (!svgText && typeof input.svg_path === 'string' && input.svg_path.trim()) {
        const abs = sandbox.resolve(input.svg_path, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(abs);
        svgText = fs.readFileSync(abs, 'utf8');
      }
      try {
        const sec = checkSvgSecurity(svgText);
        return { ok: sec.safe, safe: sec.safe, violations: sec.violations };
      } catch (err) {
        return { ok: false, safe: false, violations: [err.code || 'UNSAFE_SVG'], message: err.message };
      }
    }),
  ];
}
