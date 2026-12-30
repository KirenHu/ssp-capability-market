import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCalibration, calibrationSummary } from './core/src/calibrate.js';
import { decodeImage } from './core/src/image.js';
import { extractRaster, toCsv } from './core/src/extract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function adaptCalibrationInput(args) {
  if (args && args.origin && args.xPoint && args.yPoint) {
    return normalizeCalibration(args);
  }
  const xp = args?.x_points;
  const yp = args?.y_points;
  if (!Array.isArray(xp) || xp.length < 2 || !Array.isArray(yp) || yp.length < 2) {
    throw Object.assign(new Error('x_points (>=2) and y_points (>=2) are required.'), { code: 'INVALID_CALIBRATION' });
  }
  const x0 = xp[0];
  const x1 = xp[1];
  const y0 = yp[0];
  const y1 = yp[1];
  const px0 = x0.pixel ?? x0.px ?? x0.x;
  const px1 = x1.pixel ?? x1.px ?? x1.x;
  const py0 = y0.pixel ?? y0.py ?? y0.y;
  const py1 = y1.pixel ?? y1.py ?? y1.y;
  const vx0 = x0.value;
  const vx1 = x1.value;
  const vy0 = y0.value;
  const vy1 = y1.value;
  return normalizeCalibration({
    origin: [px0, py0],
    xPoint: [px1, py0],
    yPoint: [px0, py1],
    xOrigin: vx0,
    xValue: vx1,
    yOrigin: vy0,
    yValue: vy1,
    xScale: args.x_scale || 'linear',
    yScale: args.y_scale || 'linear',
  });
}

function formatTargetColor(tc) {
  if (typeof tc === 'string') return { color: tc, tolerance: undefined };
  if (tc && typeof tc === 'object') {
    const hex = (v) => Math.max(0, Math.min(255, Math.round(Number(v ?? 0)))).toString(16).padStart(2, '0');
    return { color: `#${hex(tc.r)}${hex(tc.g)}${hex(tc.b)}`, tolerance: tc.tolerance };
  }
  throw new Error('target_color must be { r, g, b } or a hex color string.');
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('calibrate_plot_axes', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const cal = adaptCalibrationInput(args);
      return { calibration: { ...cal, summary: calibrationSummary(cal) } };
    }),

    mk('digitize_plot_curve', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.image_path !== 'string') throw new Error('image_path is required.');
      const absImg = sandbox.resolve(args.image_path, { mustExist: true });
      if (fs.statSync(absImg).isDirectory()) {
        return { point_count: 0, points: [], csv: '', directory: sandbox.toRelative(absImg), images_found: 0 };
      }
      const buf = fs.readFileSync(absImg);
      const image = decodeImage(buf);
      const cal = adaptCalibrationInput(args.calibration);
      const { color, tolerance } = formatTargetColor(args.target_color);
      const extracted = extractRaster(image, {
        calibration: cal,
        color,
        tolerance: tolerance ?? 45,
        mode: args.mode || 'auto',
      });
      const seriesName = args.series_name ?? 'series_1';
      const csv = toCsv(extracted.points, seriesName);
      let outCsvRel;
      if (args.out_csv_path) {
        const absOut = sandbox.resolve(args.out_csv_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, csv, 'utf8');
        outCsvRel = sandbox.toRelative(absOut);
      }
      return {
        point_count: extracted.points.length,
        points: extracted.points,
        stats: extracted.stats,
        warnings: extracted.warnings,
        csv,
        ...(outCsvRel ? { out_csv_path: outCsvRel } : {}),
      };
    }),
  ];
}
