// QR code generation (text -> PNG file strictly inside tenant sandbox).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const vendorRequire = createRequire(new URL('../../vendor/_anchor.cjs', import.meta.url));
const QRCode = vendorRequire('qrcode');

export async function generateQrCode(
  text,
  { size = 256, errorCorrectionLevel = 'M', outputDir = 'qr-out', outPath, sandbox } = {}
) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('文本内容不能为空');
  }
  const ecl = ['L', 'M', 'Q', 'H'].includes(errorCorrectionLevel) ? errorCorrectionLevel : 'M';
  const clamped = Math.min(2048, Math.max(128, Math.round(size)));
  const buf = await QRCode.toBuffer(text, {
    type: 'png',
    width: clamped,
    margin: 2,
    errorCorrectionLevel: ecl,
    color: { dark: '#000000ff', light: '#ffffffff' },
  });

  const relTarget = (typeof outPath === 'string' && outPath.trim() !== '')
    ? outPath.trim()
    : path.posix.join(outputDir, `qr-${Date.now()}.png`);
  const targetAbs = sandbox.resolve(relTarget, { mustExist: false, allowRoot: false });
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  fs.writeFileSync(targetAbs, buf);
  return {
    path: sandbox.toRelative(targetAbs),
    bytes: buf.length,
    text,
    size: clamped,
    error_correction: ecl,
  };
}
