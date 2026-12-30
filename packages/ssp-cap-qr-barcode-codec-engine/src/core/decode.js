// Offline image loading + dual-engine QR/barcode decoding engine (jsQR + ZXing).
import fs from 'node:fs';
import { createRequire } from 'node:module';

const vendorRequire = createRequire(new URL('../../vendor/_anchor.cjs', import.meta.url));
const { PNG } = vendorRequire('pngjs');
const { decode: decodeJpeg } = vendorRequire('jpeg-js');
const jsQR = vendorRequire('jsqr');
const {
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
} = vendorRequire('@zxing/library');

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_JPEG_MEMORY_MB = 64;

export async function loadImageBytes(source, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(source || '').trim())) {
    const err = new Error(`E_OFFLINE_ONLY: remote URL fetching is disabled in offline mode: ${source}`);
    err.code = 'E_OFFLINE_ONLY';
    throw err;
  }
  const buf = fs.readFileSync(source);
  if (buf.length > maxBytes) throw new Error(`图片过大（${buf.length} bytes > ${maxBytes}）`);
  if (buf.length < 8) throw new Error('文件过小，不是有效图片');
  return buf;
}

export function sniffFormat(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  return null;
}

export function toRgba(buf, format) {
  if (format === 'png') {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  const jpeg = decodeJpeg(buf, { useTArray: true, maxMemoryUsageInMB: MAX_JPEG_MEMORY_MB });
  return { width: jpeg.width, height: jpeg.height, data: Buffer.from(jpeg.data) };
}

export async function decodeBarcode(source, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const buf = await loadImageBytes(source, { maxBytes });
  const format = sniffFormat(buf);
  if (format === null) {
    throw new Error(`不支持的图片格式（仅 PNG/JPEG，魔数 ${buf.subarray(0, 4).toString('hex')}）`);
  }
  const { width, height, data } = toRgba(buf, format);
  const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);

  // Engine 1: jsQR
  const byJsqr = jsQR(rgba, width, height);
  if (byJsqr !== null && byJsqr.data !== '') {
    return { found: true, content: byJsqr.data, format: 'QR_CODE', engine: 'jsqr' };
  }

  // Engine 2: @zxing/library MultiFormatReader
  const luminance = new RGBLuminanceSource(rgba, width, height);
  const bitmap = new BinaryBitmap(new HybridBinarizer(luminance));
  const reader = new MultiFormatReader();
  reader.setHints(new Map([[DecodeHintType.TRY_HARDER, true]]));
  try {
    const result = reader.decode(bitmap);
    return { found: true, content: result.getText(), format: String(result.getBarcodeFormat()), engine: 'zxing' };
  } catch {
    // No barcode present
  }
  return { found: false, content: null, format: null, engine: null };
}
