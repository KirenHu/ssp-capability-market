import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crossCompile } from './core/shared/cross-compile.js';
import { parseGlsl } from './core/shared/glsl-parse.js';
import { Evaluator } from './core/shared/glsl-eval.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('shader_cross_compile', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let glsl = args?.glsl_source;
      if (!glsl && typeof args?.glsl_path === 'string') {
        const abs = sandbox.resolve(args.glsl_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { target: args?.target || 'hlsl', source_code: '', diagnostics: ['Directory provided; specify a .glsl/.frag file.'] };
        }
        glsl = fs.readFileSync(abs, 'utf8');
      }
      if (typeof glsl !== 'string') throw new Error('Provide glsl_source or glsl_path.');
      const target = args?.target || 'hlsl';
      const compiled = crossCompile(glsl, target, { source: args?.glsl_path || 'inline.frag' });
      if (!compiled.ok) {
        const errMsg = (compiled.errors || []).map((e) => e.message).join('; ') || 'Cross-compile failed';
        throw Object.assign(new Error(errMsg), { code: 'E_SHADER_COMPILE', diagnostics: compiled.errors });
      }
      const isBin = compiled.code instanceof Uint8Array || Buffer.isBuffer(compiled.code);
      if (args?.out_path) {
        const absOut = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, isBin ? Buffer.from(compiled.code) : String(compiled.code));
      }
      if (isBin) {
        const buf = Buffer.from(compiled.code);
        return {
          target,
          spirv_binary_base64: buf.toString('base64'),
          spirv_word_count: Math.floor(buf.length / 4),
          diagnostics: compiled.warnings || [],
        };
      }
      return {
        target,
        source_code: String(compiled.code),
        diagnostics: compiled.warnings || [],
      };
    }),

    mk('shader_semantic_evaluate', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (typeof args?.glsl_source !== 'string') throw new Error('glsl_source is required.');
      const program = parseGlsl(args.glsl_source);
      const samples = Array.isArray(args.samples) && args.samples.length > 0 ? args.samples : [{ fragCoord: [0.5, 0.5, 0, 1], uniforms: {} }];
      const maxSteps = Number(args.max_steps ?? 100000);
      const results = [];
      for (const s of samples) {
        const ev = new Evaluator(program, {
          fragCoord: s.fragCoord || [0.5, 0.5, 0, 1],
          uniforms: s.uniforms || {},
          maxSteps,
        });
        const rgba = ev.runMain();
        results.push({ fragCoord: s.fragCoord || [0.5, 0.5, 0, 1], rgba });
      }
      return { results };
    }),
  ];
}
