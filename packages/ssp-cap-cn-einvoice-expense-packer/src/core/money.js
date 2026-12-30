/**
 * Exact BigInt cents (fen) arithmetic and CJK/encoding utilities.
 * Zero floating-point operations on currency values.
 *
 * Derived from upstream Apache-2.0 core engine and adapted for SSP Enterprise Capability Market.
 */

export function parseMoneyToFen(raw) {
  if (raw === null || raw === undefined) {
    throw new Error(`Empty monetary value: ${JSON.stringify(raw)}`);
  }
  const str = String(raw);
  if (str.includes('\0')) {
    throw new Error('Monetary value contains illegal null byte.');
  }
  const cleaned = str.trim().replace(/[¥￥,\s元]/g, '');
  if (!cleaned) {
    throw new Error(`Empty monetary value: ${JSON.stringify(raw)}`);
  }
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid monetary value: ${JSON.stringify(raw)}`);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fracRaw = match[3] ?? '';
  const fracTwo = (fracRaw + '00').slice(0, 2);
  let fen = whole * 100n + BigInt(fracTwo);
  // Deterministic half-up (away from zero) rounding when input has >2 decimal places (e.g., 0.005 -> 0.01)
  if (fracRaw.length > 2 && Number(fracRaw[2]) >= 5) {
    fen += 1n;
  }
  return sign * fen;
}

export function formatFen(fen) {
  const val = typeof fen === 'bigint' ? fen : BigInt(fen);
  const negative = val < 0n;
  const abs = negative ? -val : val;
  const whole = abs / 100n;
  const rem = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${rem}`;
}

export function decodeSmartText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf-16le' };
  }
  const utf8Text = buf.toString('utf8');
  if (!utf8Text.includes('\ufffd')) {
    return { text: utf8Text, encoding: 'utf-8' };
  }
  try {
    const gbDecoder = new TextDecoder('gb18030');
    return { text: gbDecoder.decode(buf), encoding: 'gb18030' };
  } catch {
    return { text: utf8Text, encoding: 'utf-8-lossy' };
  }
}

export function detectMagicKind(buf, filename) {
  if (buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
    return 'pdf';
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return 'ofd';
  }
  const head = decodeSmartText(buf.subarray(0, Math.min(buf.length, 512))).text.trimStart();
  const ext = filename.toLowerCase();
  if (
    head.startsWith('<?xml') ||
    head.startsWith('<eInvoice') ||
    head.startsWith('<Invoice') ||
    ext.endsWith('.xml')
  ) {
    return 'xml';
  }
  if (ext.endsWith('.csv') || ext.endsWith('.txt') || head.includes(',') || head.includes('\t')) {
    return 'csv';
  }
  return 'unknown';
}
