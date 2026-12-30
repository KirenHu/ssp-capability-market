/**
 * Hardened minimal zero-dependency DOCX text extractor for SSP Enterprise Capability Market.
 * Fixes upstream zip-bomb OOM risk (enforces maxOutputLength & entry count ceiling),
 * adds strict buffer bounds checking on ZIP central directory / local headers,
 * and decodes numeric XML character entities (&#x...; and &#...;).
 */
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;
const MAX_ZIP_ENTRIES = 1024;
const MAX_DECOMPRESSED_BYTES = 20 * 1024 * 1024;

function 找EOCD(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) return i;
  }
  return -1;
}

/** Extract a single entry from a DOCX/ZIP buffer with strict bounds & zip-bomb limits. */
export function 取条目(buf, 目标名) {
  const eocd = 找EOCD(buf);
  if (eocd < 0) throw new Error('不是有效的 docx/zip（找不到 EOCD）');
  const 总数 = buf.readUInt16LE(eocd + 10);
  if (总数 > MAX_ZIP_ENTRIES) {
    throw new Error(`docx/zip 条目数超过安全上限（${总数} > ${MAX_ZIP_ENTRIES}）`);
  }
  let 偏移 = buf.readUInt32LE(eocd + 16);
  if (偏移 >= buf.length) {
    throw new Error('损坏的 docx/zip：中央目录偏移越界');
  }
  for (let i = 0; i < 总数; i += 1) {
    if (偏移 + 46 > buf.length) {
      throw new Error('损坏的 docx/zip：中央目录头截断');
    }
    if (buf.readUInt32LE(偏移) !== CEN) {
      throw new Error('损坏的 docx/zip：中央目录签名不匹配');
    }
    const 方法 = buf.readUInt16LE(偏移 + 10);
    const 压缩后 = buf.readUInt32LE(偏移 + 20);
    const 未压缩 = buf.readUInt32LE(偏移 + 24);
    const 名长 = buf.readUInt16LE(偏移 + 28);
    const 额外 = buf.readUInt16LE(偏移 + 30);
    const 注释 = buf.readUInt16LE(偏移 + 32);
    const 本偏移 = buf.readUInt32LE(偏移 + 42);
    if (偏移 + 46 + 名长 + 额外 + 注释 > buf.length) {
      throw new Error('损坏的 docx/zip：条目元数据超出文件长度');
    }
    const 名 = buf.subarray(偏移 + 46, 偏移 + 46 + 名长).toString('utf8');
    if (名 === 目标名) {
      if (未压缩 > MAX_DECOMPRESSED_BYTES) {
        throw new Error(`docx 条目 ${目标名} 声明解压大小超限（>${MAX_DECOMPRESSED_BYTES} bytes）`);
      }
      if (本偏移 + 30 > buf.length || buf.readUInt32LE(本偏移) !== LOC) {
        throw new Error('损坏的 docx/zip：本地文件头无效或截断');
      }
      const 名长2 = buf.readUInt16LE(本偏移 + 26);
      const 额外2 = buf.readUInt16LE(本偏移 + 28);
      const 起 = 本偏移 + 30 + 名长2 + 额外2;
      if (起 + 压缩后 > buf.length) {
        throw new Error('损坏的 docx/zip：条目压缩数据截断');
      }
      const 数据 = buf.subarray(起, 起 + 压缩后);
      if (方法 === 0) {
        if (数据.length > MAX_DECOMPRESSED_BYTES) {
          throw new Error(`docx 条目 ${目标名} 超过最大允许大小`);
        }
        return 数据;
      }
      if (方法 === 8) {
        return inflateRawSync(数据, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      }
      throw new Error(`不支持的压缩方式 ${方法}`);
    }
    偏移 += 46 + 名长 + 额外 + 注释;
  }
  return null;
}

const 实体 = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
function 解实体(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&(amp|lt|gt|quot|apos);/g, (m) => 实体[m] || m);
}

/** XML -> plain text */
export function xml取文(xml) {
  return 解实体(
    xml
      .replace(/<w:tab[^>]*\/>/g, '\t')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tc>/g, ' ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Read plain text body from a .docx file */
export function 读docx(路径) {
  const buf = readFileSync(路径);
  const xml = 取条目(buf, 'word/document.xml');
  if (!xml) throw new Error('docx 里没有 word/document.xml（不是有效的 Word 文档）');
  return xml取文(xml.toString('utf8'));
}
