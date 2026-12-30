import fs from 'node:fs';
import { render } from '../../vendor/node_modules/takumi-js/dist/index.mjs';

const WASM_BYTES = fs.readFileSync(
  new URL('../../vendor/node_modules/@takumi-rs/wasm/pkg/takumi_wasm_bg.wasm', import.meta.url)
);

const MEDIA_TYPES = Object.freeze({
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
});

export const MAX_RASTER_DIM = 4096;
export const MIN_SCALE = 0.5;
export const MAX_SCALE = 4;

function makeValidationError(message) {
  const err = new Error(message);
  err.code = 'E_INVALID_RENDER_PARAMS';
  return err;
}

export async function renderHtmlImage({ html, width, height, scale = 1, format = 'png', fonts = [] }) {
  if (typeof html !== 'string' || html.trim().length === 0) {
    throw makeValidationError('html must be a non-empty string');
  }
  const fmt = String(format || 'png').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(MEDIA_TYPES, fmt)) {
    throw makeValidationError(`Unsupported image format "${format}" (allowed: png, jpeg, webp)`);
  }
  const w = Number(width);
  const h = Number(height);
  const s = Number(scale);
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) {
    throw makeValidationError(`width and height must be positive finite numbers (got ${width}x${height})`);
  }
  if (!Number.isFinite(s) || s < MIN_SCALE || s > MAX_SCALE) {
    throw makeValidationError(`scale must be between ${MIN_SCALE} and ${MAX_SCALE} (got ${scale})`);
  }
  const rasterWidth = Math.round(w * s);
  const rasterHeight = Math.round(h * s);
  if (rasterWidth > MAX_RASTER_DIM || rasterHeight > MAX_RASTER_DIM) {
    throw makeValidationError(`Raster dimensions ${rasterWidth}x${rasterHeight} exceed safety cap ${MAX_RASTER_DIM}x${MAX_RASTER_DIM}`);
  }

  const startedAt = Date.now();
  const data = await render(html, {
    width: rasterWidth,
    height: rasterHeight,
    devicePixelRatio: s,
    fonts,
    format: fmt,
    module: WASM_BYTES,
  });
  return {
    data: Buffer.from(data),
    mediaType: MEDIA_TYPES[fmt],
    rasterWidth,
    rasterHeight,
    ms: Date.now() - startedAt,
  };
}
