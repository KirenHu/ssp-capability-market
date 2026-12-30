/**
 * SSP Service Adapter for ssp-cap-image-copy-move-forensics
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeImage } from './core/analyze.js';
import { decodePng, PngError } from './core/png.js';
import { renderSarif } from './core/report.js';
import { verifyFigureAssetV2 } from './core/v2-asset-guard.js';
import { VERSION } from './core/version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const MAX_PNG_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;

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

function loadPngBytes(args, sandbox) {
  if (args?.image_base64) {
    const buf = Buffer.from(String(args.image_base64), 'base64');
    if (buf.length > MAX_PNG_FILE_BYTES) {
      throw new PngError('IMAGE_DIMENSION_OR_SIZE_LIMIT_EXCEEDED', 'PNG payload exceeds 32 MiB limit');
    }
    return { bytes: buf, label: 'inline-base64.png' };
  }
  if (!args?.image_path || typeof args.image_path !== 'string') {
    throw new PngError('INVALID_INPUT', 'Missing image_path or image_base64');
  }
  const abs = sandbox.resolve(args.image_path, { mustExist: true, allowRoot: true });
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    const files = fs.readdirSync(abs).filter((f) => /\.png$/i.test(f));
    return { directoryProbe: { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files } };
  }
  if (st.size > MAX_PNG_FILE_BYTES) {
    throw new PngError('IMAGE_DIMENSION_OR_SIZE_LIMIT_EXCEEDED', 'PNG file exceeds 32 MiB limit');
  }
  return { bytes: fs.readFileSync(abs), label: sandbox.toRelative(abs) };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('detect_image_copy_move', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const loaded = loadPngBytes(args, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const decoded = decodePng(loaded.bytes, { maxPixels: MAX_PIXELS });
      const opts = {};
      if (Number.isInteger(args?.block_size) && args.block_size >= 8) opts.blockSize = args.block_size;
      const analysis = analyzeImage(decoded, opts);
      const res = {
        image: loaded.label,
        width: analysis.width,
        height: analysis.height,
        block_size: analysis.blockSize,
        blocks: analysis.blocks,
        considered_blocks: analysis.considered,
        duplicate_pairs: analysis.duplicatePairs,
        flipped_pairs: analysis.flippedPairs,
        matches: analysis.matches,
        warnings: analysis.warnings,
      };
      if (args?.include_sarif !== false) {
        res.sarif = renderSarif(analysis, VERSION);
      }
      return res;
    }),

    mkTool('inspect_png_integrity_metadata', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const loaded = loadPngBytes(args, sandbox);
      if (loaded.directoryProbe) return loaded.directoryProbe;
      const bytes = loaded.bytes;
      const decoded = decodePng(bytes, { maxPixels: MAX_PIXELS });
      const guard = verifyFigureAssetV2({
        width: decoded.width,
        height: decoded.height,
        bytes: bytes.length,
        format: 'png',
      });
      return {
        image: loaded.label,
        size_bytes: bytes.length,
        width: decoded.width,
        height: decoded.height,
        pixel_count: decoded.width * decoded.height,
        bit_depth: bytes[24],
        color_type: bytes[25],
        asset_guard: guard,
      };
    }),
  ];
}
