/**
 * SSP Service Adapter for ssp-cap-headless-html-rasterizer
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFonts } from './core/fonts.js';
import { renderHtmlImage } from './core/render.js';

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
    if (Array.isArray(v) && /file|path/i.test(k)) {
      for (const item of v) {
        if (typeof item === 'string') sandbox.resolve(item, { mustExist: false, allowRoot: false });
      }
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
    mkTool('html_rasterize_image', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      let html = typeof args?.html === 'string' ? args.html : '';
      if (!html && args?.html_path) {
        const absHtml = sandbox.resolve(args.html_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(absHtml).isDirectory()) {
          const files = fs.readdirSync(absHtml).filter((f) => /\.html?$/i.test(f));
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(absHtml), files };
        }
        html = fs.readFileSync(absHtml, 'utf8');
      }
      const fonts = resolveFonts(args?.font_files, sandbox);
      let absOut = null;
      if (args?.out_path) {
        absOut = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
      }
      const res = await renderHtmlImage({
        html,
        width: args?.width,
        height: args?.height,
        scale: args?.scale ?? 1,
        format: args?.format ?? 'png',
        fonts,
      });
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, res.data);
        return {
          ok: true,
          media_type: res.mediaType,
          raster_width: res.rasterWidth,
          raster_height: res.rasterHeight,
          size_bytes: res.data.length,
          duration_ms: res.ms,
          out_path: sandbox.toRelative(absOut),
        };
      }
      return {
        ok: true,
        media_type: res.mediaType,
        raster_width: res.rasterWidth,
        raster_height: res.rasterHeight,
        size_bytes: res.data.length,
        duration_ms: res.ms,
        base64: res.data.toString('base64'),
      };
    }),
  ];
}
