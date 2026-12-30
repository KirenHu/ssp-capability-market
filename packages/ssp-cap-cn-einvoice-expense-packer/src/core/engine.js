/**
 * Core Chinese e-invoice (OFD/XML/PDF) parser, deduplication & tax-reconciliation auditor,
 * payment-slip matcher, UTF-8 BOM CSV exporter, and pure-JS A4 PDF 1.4 generator.
 *
 * Derived from upstream Apache-2.0 core engine and hardened for SSP Enterprise Capability Market:
 * - Zero external runtime dependencies
 * - Strict tenant sandbox enforcement on all file walks and atomic writes
 * - Real Chinese e-invoice <TotalTax-includedAmount> support & swapped tax-inclusive/exclusive detection
 * - CSV swapped column order resilience (prefers tax-inclusive/paid column over tax-exclusive column)
 * - Configurable fen rounding tolerance for payment-slip matching
 * - Prompt-injection boundary scanning on untrusted document strings
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeSmartText, detectMagicKind, formatFen, parseMoneyToFen } from './money.js';
import { extractZipEntries } from './zip.js';
import { SandboxError, sanitizeUntrustedText } from '../lib/sandbox.mjs';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function atomicWriteFile(targetPath, data) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, targetPath);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractXmlTag(xml, tagNames) {
  for (const tag of tagNames) {
    const escaped = escapeRegex(tag);
    const re = new RegExp(
      `<(?:[a-zA-Z0-9_-]+:)?${escaped}(?:\\s[^>]*)?>([^<]+)</(?:[a-zA-Z0-9_-]+:)?${escaped}>`,
      'i'
    );
    const m = re.exec(xml);
    if (m && m[1].trim()) {
      return { tag, value: m[1].trim() };
    }
  }
  return null;
}

function assertWellFormedXmlBasics(xml) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    throw new Error('Empty XML content.');
  }
  if (xml.includes('\0')) {
    throw new Error('Malformed XML: contains illegal null byte.');
  }
  const trimmed = xml.trim();
  if (!trimmed.startsWith('<')) {
    throw new Error('Malformed XML: missing leading XML tag.');
  }
  // Verify root element has a matching closing tag (ignoring XML declaration, comments, DOCTYPE)
  const stripped = trimmed
    .replace(/^<\?xml[\s\S]*?\?>\s*/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  const rootOpen = /^<([a-zA-Z0-9_:-]+)(?:\s[^>]*)?>/.exec(stripped);
  if (!rootOpen) {
    throw new Error('Malformed XML: unable to parse root opening element.');
  }
  const rootName = rootOpen[1];
  const closeRe = new RegExp(`</${escapeRegex(rootName)}\\s*>$`);
  if (!closeRe.test(stripped)) {
    throw new Error(`Malformed XML: unclosed root element <${rootName}>.`);
  }
  // Check for dangling unclosed opening bracket
  const opens = (stripped.match(/</g) || []).length;
  const closes = (stripped.match(/>/g) || []).length;
  if (opens !== closes) {
    throw new Error('Malformed XML: unbalanced angle brackets.');
  }
}

function normalizeDate(raw) {
  const m = /(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/.exec(raw || '');
  if (!m) return (raw || '').trim().slice(0, 10);
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

function inferCategory(text) {
  if (/餐饮|餐费|美食|咖啡|星巴克|瑞幸|美团外卖|饭店|酒楼/.test(text)) return '餐饮';
  if (/火车|铁路|12306|航空|机票|客票|打车|滴滴|出行|出租车|地铁/.test(text)) return '交通差旅';
  if (/酒店|住宿|宾馆|民宿|如家|汉庭|全季|亚朵/.test(text)) return '住宿';
  if (/办公|文具|耗材|打印|快递|顺丰/.test(text)) return '办公杂费';
  return '其他';
}

function parseInvoiceFromXmlText(xml, filePath, relPath, format, sha256, injectionFlags) {
  assertWellFormedXmlBasics(xml);

  const invoiceCode = (extractXmlTag(xml, ['InvoiceCode', 'Fpdm', 'TaxControlCode'])?.value || '').trim();
  const invoiceNo = (extractXmlTag(xml, ['InvoiceNo', 'InvoiceNumber', 'Fphm', 'EInvoiceNo'])?.value || '').trim();
  const issueDate = normalizeDate(
    extractXmlTag(xml, ['IssueTime', 'IssueDate', 'Kprq', 'BillingDate'])?.value || ''
  );

  const sellerRaw = extractXmlTag(xml, ['SellerName', 'XsfMc', 'SalerName'])?.value || '';
  const buyerRaw = extractXmlTag(xml, ['BuyerName', 'GmfMc', 'PurchaserName'])?.value || '';
  const itemRaw = extractXmlTag(xml, ['ItemName', 'GoodsName', 'Hpmc'])?.value || sellerRaw;

  const sellerSan = sanitizeUntrustedText(sellerRaw, { field: `${relPath}:sellerName` });
  const buyerSan = sanitizeUntrustedText(buyerRaw, { field: `${relPath}:buyerName` });
  const itemSan = sanitizeUntrustedText(itemRaw, { field: `${relPath}:itemName` });
  for (const s of [sellerSan, buyerSan, itemSan]) {
    if (s.flagged) injectionFlags.push(...s.flags);
  }

  // Explicit tax-inclusive tags first (including real CN e-invoice hyphenated TotalTax-includedAmount)
  const explicitInclMatch = extractXmlTag(xml, [
    'TaxInclusiveTotalAmount',
    'TotalTax-includedAmount',
    'TotalTaxIncludedAmount',
    'Jshj',
    'AmountWithTax',
  ]);
  const explicitExclMatch = extractXmlTag(xml, [
    'TaxExclusiveTotalAmount',
    'TotalTax-excludedAmount',
    'TotalTaxExcludedAmount',
    'Hjje',
    'AmountWithoutTax',
  ]);
  const genericTotalMatch = extractXmlTag(xml, ['TotalAmount']);
  const taxMatch = extractXmlTag(xml, ['TotalTaxAm', 'TotalTaxAmount', 'TaxAmount', 'Hjse']);

  const totalRaw = explicitInclMatch?.value || genericTotalMatch?.value || '';
  if (!invoiceNo || !totalRaw) {
    throw new Error('Missing mandatory invoice number or tax-inclusive total amount in XML/OFD.');
  }

  const fen = parseMoneyToFen(totalRaw);
  // If explicit tax-inclusive exists alongside <TotalAmount>, <TotalAmount> represents tax-exclusive amount in CN e-invoices.
  const exclRaw = explicitExclMatch?.value || (explicitInclMatch && genericTotalMatch ? genericTotalMatch.value : '');
  const taxExclusiveFen = exclRaw ? parseMoneyToFen(exclRaw) : null;
  const taxAmountFen = taxMatch?.value ? parseMoneyToFen(taxMatch.value) : null;

  const taxAnomalies = [];
  if (taxExclusiveFen !== null) {
    // Detect swapped tax-inclusive vs tax-exclusive fields (when positive and inclusive < exclusive)
    if (fen > 0n && taxExclusiveFen > 0n && fen < taxExclusiveFen) {
      taxAnomalies.push({
        code: 'TAX_FIELDS_SWAPPED',
        severity: 'high',
        message: `Tax-inclusive amount (${formatFen(fen)}) is smaller than tax-exclusive amount (${formatFen(taxExclusiveFen)}) in ${path.basename(filePath)}; possible swapped fields.`,
      });
    }
    // Check tax arithmetic reconciliation: taxExclusive + taxAmount ~= taxInclusive (1 fen rounding tolerance)
    if (taxAmountFen !== null) {
      const expectedIncl = taxExclusiveFen + taxAmountFen;
      const diff = fen >= expectedIncl ? fen - expectedIncl : expectedIncl - fen;
      if (diff > 1n) {
        taxAnomalies.push({
          code: 'TAX_ARITHMETIC_MISMATCH',
          severity: 'high',
          message: `Tax reconciliation mismatch in ${path.basename(filePath)}: excl(${formatFen(taxExclusiveFen)}) + tax(${formatFen(taxAmountFen)}) = ${formatFen(expectedIncl)} vs incl(${formatFen(fen)}), diff=${formatFen(diff)} CNY.`,
        });
      }
    }
  }

  return {
    filePath: relPath,
    filename: path.basename(filePath),
    format,
    sha256,
    invoiceCode,
    invoiceNo,
    issueDate,
    sellerName: sellerSan.text,
    buyerName: buyerSan.text,
    category: inferCategory(`${sellerSan.text} ${itemSan.text}`),
    amountFen: fen.toString(),
    amountFormatted: formatFen(fen),
    taxExclusiveFen: taxExclusiveFen !== null ? taxExclusiveFen.toString() : null,
    taxAmountFen: taxAmountFen !== null ? taxAmountFen.toString() : null,
    taxAnomalies,
    isRedInk: fen < 0n || /红字|冲销/.test(xml),
  };
}

function parseInvoiceFromPdfBuffer(buf, filePath, relPath, sha256, injectionFlags) {
  const raw = buf.toString('latin1');
  const utf8 = buf.toString('utf8');
  const combined = `${utf8}\n${raw}`;
  const noMatch = /(?:发票号码|Invoice\s*No\.?|号码)[:：\s]*([0-9]{8,20})/i.exec(combined);
  const codeMatch = /(?:发票代码|Invoice\s*Code)[:：\s]*([0-9]{10,12})/i.exec(combined);
  const dateMatch = /(?:开票日期|Date)[:：\s]*(\d{4}[-/年]\d{1,2}[-/月]\d{1,2})/i.exec(combined);
  const amtMatch = /(?:价税合计|小写|合计|Total)[^0-9+-]{0,20}([+-]?\d+(?:\.\d{1,2})?)/i.exec(combined);
  if (!noMatch || !amtMatch) {
    throw new Error('Unable to extract invoice number/amount from PDF text layer (scanned image PDF requires OCR preprocessing).');
  }
  const san = sanitizeUntrustedText(utf8.slice(0, 2000), { field: `${relPath}:pdfText` });
  if (san.flagged) injectionFlags.push(...san.flags);

  const fen = parseMoneyToFen(amtMatch[1]);
  return {
    filePath: relPath,
    filename: path.basename(filePath),
    format: 'pdf',
    sha256,
    invoiceCode: (codeMatch?.[1] ?? '').trim(),
    invoiceNo: noMatch[1].trim(),
    issueDate: dateMatch ? normalizeDate(dateMatch[1]) : '',
    sellerName: '',
    buyerName: '',
    category: inferCategory(combined),
    amountFen: fen.toString(),
    amountFormatted: formatFen(fen),
    taxExclusiveFen: null,
    taxAmountFen: null,
    taxAnomalies: [],
    isRedInk: fen < 0n || /红字/.test(combined),
  };
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function resolveCsvAmountColumn(header) {
  const isTaxExclusiveOrTaxOnly = (h) => /不含税|税额|tax[_-\s]?exclusive|net[_-\s]?amount|tax[_-\s]?only/i.test(h);
  // Priority 1: explicit tax-inclusive / actual paid amount column
  const inclIdx = header.findIndex(
    (h) =>
      !isTaxExclusiveOrTaxOnly(h) &&
      /价税合计|含税金额|实付金额|付款金额|支付金额|交易金额|tax[_-\s]?inclusive|amount[_-\s]?with[_-\s]?tax|paid[_-\s]?amount|total[_-\s]?amount/i.test(h)
  );
  if (inclIdx >= 0) return inclIdx;
  // Priority 2: generic amount column that is NOT tax-exclusive/tax-only
  const genericNonExclIdx = header.findIndex((h) => !isTaxExclusiveOrTaxOnly(h) && /金额|amount/i.test(h));
  if (genericNonExclIdx >= 0) return genericNonExclIdx;
  // Priority 3: last-resort fallback
  return header.findIndex((h) => /金额|amount/i.test(h));
}

function parsePaymentSlipsFromCsv(buf, filePath, relPath, injectionFlags) {
  const { text } = decodeSmartText(buf);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headerIdx = lines.findIndex((l) => /交易时间|付款时间|交易日期|date/i.test(l) && /金额|amount/i.test(l));
  if (headerIdx < 0) return [];

  const header = splitCsvLine(lines[headerIdx]);
  const findCol = (re) => header.findIndex((h) => re.test(h));
  const timeCol = findCol(/交易时间|付款时间|交易日期|date/i);
  const partyCol = findCol(/交易对方|商户|对方|merchant|counterparty/i);
  const amtCol = resolveCsvAmountColumn(header);
  const tradeNoCol = findCol(/交易单号|订单号|流水号|trade_no|id/i);
  const dirCol = findCol(/收\/支|收支|type/i);

  const headBanner = lines.slice(0, headerIdx + 1).join('\n');
  const platform = /微信支付/.test(headBanner)
    ? 'wechat'
    : /支付宝/.test(headBanner)
      ? 'alipay'
      : /银行|卡号/.test(headBanner)
        ? 'bank'
        : 'generic';

  const slips = [];
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i]);
    if (cols.length < 2) continue;
    if (dirCol >= 0 && /收入|不计收支/.test(cols[dirCol] ?? '')) continue;
    const rawAmt = cols[amtCol] ?? '';
    if (!rawAmt) continue;
    try {
      const fen = parseMoneyToFen(rawAmt);
      const absFen = fen < 0n ? -fen : fen;
      const tradeTime = cols[timeCol] ?? '';
      const rawParty = (cols[partyCol] ?? '').replace(/^["']|["']$/g, '');
      const partySan = sanitizeUntrustedText(rawParty, { field: `${relPath}#L${i + 1}:counterparty` });
      if (partySan.flagged) injectionFlags.push(...partySan.flags);

      slips.push({
        filePath: relPath,
        filename: path.basename(filePath),
        rowNo: i + 1,
        platform,
        tradeTime,
        tradeDate: normalizeDate(tradeTime),
        counterparty: partySan.text,
        amountFen: absFen.toString(),
        amountFormatted: formatFen(absFen),
        tradeNo: (cols[tradeNoCol] ?? `${path.basename(filePath)}#L${i + 1}`).replace(/\t/g, ''),
      });
    } catch {
      // Skip footer summary lines cleanly.
    }
  }
  return slips;
}

async function walkFilesSandboxed(dir, sandbox, warnings) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        sandbox.assertNoSymlinkEscape(full);
      } catch (err) {
        if (err instanceof SandboxError) {
          throw err;
        }
        warnings.push({
          filePath: sandbox.toRelative(full),
          code: 'W_SYMLINK_REJECTED',
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      out.push(...(await walkFilesSandboxed(full, sandbox, warnings)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export async function scanExpenseFolder(folderPath, sandbox) {
  const resolved = sandbox.resolve(folderPath, { mustExist: true, allowRoot: true });
  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new Error(`Not a directory: ${folderPath}`);
  }
  const warnings = [];
  const injectionFlags = [];
  const files = await walkFilesSandboxed(resolved, sandbox, warnings);
  const invoices = [];
  const slips = [];

  for (const filePath of files) {
    const relPath = sandbox.toRelative(filePath);
    try {
      const buf = await readFile(filePath);
      if (buf.length === 0) {
        warnings.push({ filePath: relPath, code: 'W_EMPTY_FILE', message: 'Skipped empty file.' });
        continue;
      }
      const kind = detectMagicKind(buf, filePath);
      const sha256 = sha256Hex(buf);
      if (kind === 'ofd') {
        const zipEntries = extractZipEntries(buf);
        const xmlEntry =
          zipEntries.find((e) => /original_invoice\.xml$/i.test(e.name)) ??
          zipEntries.find((e) => /invoice.*\.xml$/i.test(e.name)) ??
          zipEntries.find(
            (e) =>
              e.name.toLowerCase().endsWith('.xml') &&
              /InvoiceNo|Fphm|TaxInclusiveTotalAmount|TotalTax-includedAmount/i.test(decodeSmartText(e.data).text)
          );
        if (!xmlEntry) {
          warnings.push({
            filePath: relPath,
            code: 'W_OFD_NO_XML',
            message: 'OFD archive contains no recognizable invoice XML.',
          });
          continue;
        }
        const xmlText = decodeSmartText(xmlEntry.data).text;
        invoices.push(parseInvoiceFromXmlText(xmlText, filePath, relPath, 'ofd', sha256, injectionFlags));
      } else if (kind === 'xml') {
        const xmlText = decodeSmartText(buf).text;
        invoices.push(parseInvoiceFromXmlText(xmlText, filePath, relPath, 'xml', sha256, injectionFlags));
      } else if (kind === 'pdf') {
        invoices.push(parseInvoiceFromPdfBuffer(buf, filePath, relPath, sha256, injectionFlags));
      } else if (kind === 'csv') {
        const parsedSlips = parsePaymentSlipsFromCsv(buf, filePath, relPath, injectionFlags);
        if (parsedSlips.length > 0) slips.push(...parsedSlips);
      }
    } catch (err) {
      warnings.push({
        filePath: relPath,
        code: 'W_PARSE_ISOLATED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    folder: sandbox.toRelative(resolved),
    invoices,
    slips,
    warnings,
    promptInjectionFlags: injectionFlags,
  };
}

function buildInvoiceKey(inv) {
  const no = (inv.invoiceNo || '').trim();
  const code = (inv.invoiceCode || '').trim();
  // 20-digit Chinese fully-digitalized e-invoice numbers are globally unique without invoiceCode
  if (no.length === 20 && /^\d{20}$/.test(no)) {
    return no;
  }
  return code ? `${code}-${no}` : no;
}

export function dedupAndAuditInvoices(invoices) {
  const seenByKey = new Map();
  const uniqueInvoices = [];
  const duplicateFiles = [];
  const riskFlags = [];

  let grossScannedFen = 0n;
  let duplicateExcludedFen = 0n;

  for (const inv of invoices) {
    const fen = BigInt(inv.amountFen);
    grossScannedFen += fen;
    const key = buildInvoiceKey(inv);
    const prev = seenByKey.get(key);
    if (prev) {
      duplicateExcludedFen += fen;
      duplicateFiles.push({
        filePath: inv.filePath,
        duplicateOf: prev.filePath,
        invoiceKey: key,
        amountFen: inv.amountFen,
      });
      riskFlags.push({
        code: 'DUPLICATE_INVOICE',
        severity: 'high',
        invoiceKey: key,
        message: `Duplicate invoice ${key}: ${inv.filename} matches ${prev.filename}.`,
      });
      continue;
    }

    seenByKey.set(key, inv);
    uniqueInvoices.push(inv);

    if (Array.isArray(inv.taxAnomalies)) {
      for (const anom of inv.taxAnomalies) {
        riskFlags.push({
          code: anom.code,
          severity: anom.severity,
          invoiceKey: key,
          message: anom.message,
        });
      }
    }

    if (inv.isRedInk) {
      riskFlags.push({
        code: 'RED_INK_CREDIT',
        severity: 'high',
        invoiceKey: key,
        message: `Red-ink / credit note detected (${inv.amountFormatted} CNY) in ${inv.filename}.`,
      });
    }

    if (inv.category === '餐饮' && /^\d{4}-\d{2}-\d{2}$/.test(inv.issueDate)) {
      const day = new Date(`${inv.issueDate}T00:00:00Z`).getUTCDay();
      if (day === 0 || day === 6) {
        riskFlags.push({
          code: 'WEEKEND_DINING',
          severity: 'warn',
          invoiceKey: key,
          message: `Weekend dining invoice on ${inv.issueDate} (${inv.sellerName || inv.filename}, ${inv.amountFormatted} CNY).`,
        });
      }
    }
  }

  // Detect consecutive numeric invoice numbers
  const numericInvoices = uniqueInvoices
    .filter((i) => /^\d+$/.test(i.invoiceNo))
    .map((i) => ({ inv: i, num: BigInt(i.invoiceNo), key: buildInvoiceKey(i) }))
    .sort((a, b) => (a.num < b.num ? -1 : a.num > b.num ? 1 : 0));

  for (let i = 1; i < numericInvoices.length; i += 1) {
    if (numericInvoices[i].num - numericInvoices[i - 1].num === 1n) {
      riskFlags.push({
        code: 'CONSECUTIVE_INVOICE_NO',
        severity: 'warn',
        invoiceKey: numericInvoices[i].key,
        message: `Consecutive invoice numbers detected: ${numericInvoices[i - 1].inv.invoiceNo} and ${numericInvoices[i].inv.invoiceNo}.`,
      });
    }
  }

  const netFen = uniqueInvoices.reduce((acc, inv) => acc + BigInt(inv.amountFen), 0n);
  return {
    uniqueInvoices,
    duplicateFiles,
    riskFlags,
    grossScannedTotalFen: grossScannedFen.toString(),
    duplicateExcludedTotalFen: duplicateExcludedFen.toString(),
    netTotalFen: netFen.toString(),
    netTotalFormatted: formatFen(netFen),
  };
}

export function matchInvoicesWithSlips(invoices, slips, maxDateDiffDays = 3, amountToleranceFen = 0n) {
  const tol = typeof amountToleranceFen === 'bigint' ? amountToleranceFen : BigInt(amountToleranceFen ?? 0);
  if (tol < 0n) throw new Error('amountToleranceFen must be >= 0');

  const usedSlipIdx = new Set();
  const matched = [];
  const unmatchedInvoices = [];

  const dayDiff = (d1, d2) => {
    if (!d1 || !d2 || !/^\d{4}-\d{2}-\d{2}$/.test(d1) || !/^\d{4}-\d{2}-\d{2}$/.test(d2)) {
      return Number.POSITIVE_INFINITY;
    }
    const t1 = Date.parse(`${d1}T00:00:00Z`);
    const t2 = Date.parse(`${d2}T00:00:00Z`);
    if (!Number.isFinite(t1) || !Number.isFinite(t2)) {
      return Number.POSITIVE_INFINITY;
    }
    return Math.round(Math.abs(t1 - t2) / (24 * 3600 * 1000));
  };

  for (const inv of invoices) {
    const key = buildInvoiceKey(inv);
    const targetFen = BigInt(inv.amountFen);
    if (targetFen <= 0n) continue;

    let bestIdx = -1;
    let bestAmtDiff = null;
    let bestDateDiff = Number.POSITIVE_INFINITY;

    for (let i = 0; i < slips.length; i += 1) {
      if (usedSlipIdx.has(i)) continue;
      const slipFen = BigInt(slips[i].amountFen);
      const amtDiff = slipFen >= targetFen ? slipFen - targetFen : targetFen - slipFen;
      if (amtDiff > tol) continue;

      const dDiff = dayDiff(inv.issueDate, slips[i].tradeDate);
      if (dDiff > maxDateDiffDays) continue;

      // Prefer exact amount match first, then closest date
      if (
        bestIdx < 0 ||
        amtDiff < bestAmtDiff ||
        (amtDiff === bestAmtDiff && dDiff < bestDateDiff)
      ) {
        bestIdx = i;
        bestAmtDiff = amtDiff;
        bestDateDiff = dDiff;
      }
    }

    if (bestIdx >= 0) {
      usedSlipIdx.add(bestIdx);
      matched.push({
        invoiceKey: key,
        invoiceFile: inv.filename,
        slipTradeNo: slips[bestIdx].tradeNo,
        slipCounterparty: slips[bestIdx].counterparty,
        invoiceAmountFormatted: inv.amountFormatted,
        slipAmountFormatted: slips[bestIdx].amountFormatted,
        amountDiffFen: bestAmtDiff.toString(),
        dateDiffDays: bestDateDiff,
      });
    } else {
      unmatchedInvoices.push({
        invoiceKey: key,
        filename: inv.filename,
        amountFormatted: inv.amountFormatted,
        issueDate: inv.issueDate,
      });
    }
  }

  const unmatchedSlips = slips
    .filter((_, idx) => !usedSlipIdx.has(idx))
    .map((s) => ({
      tradeNo: s.tradeNo,
      counterparty: s.counterparty,
      amountFormatted: s.amountFormatted,
      tradeDate: s.tradeDate,
    }));

  return { matched, unmatchedInvoices, unmatchedSlips };
}

function escapePdfAscii(text) {
  return String(text || '')
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Pure-JS A4 PDF 1.4 generator for print-ready 2-up/4-up reimbursement sheets.
 * Zero external binaries or native dependencies.
 */
export async function generateA4LayoutPdf(invoices, outputPath, sandbox, layout = '2-up-portrait') {
  const validLayouts = new Set(['2-up-portrait', '2-up-landscape', '4-up']);
  if (!validLayouts.has(layout)) {
    throw new Error(`Invalid layout: ${layout}. Allowed: 2-up-portrait, 2-up-landscape, 4-up.`);
  }
  const resolved = sandbox.resolve(outputPath, { mustExist: false, allowRoot: false });
  const perPage = layout === '4-up' ? 4 : 2;
  const pageWidth = layout === '2-up-landscape' ? 842 : 595;
  const pageHeight = layout === '2-up-landscape' ? 595 : 842;
  const pageCount = Math.max(1, Math.ceil(invoices.length / perPage));
  const objects = [];

  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  const pageObjNums = [];
  for (let p = 0; p < pageCount; p += 1) pageObjNums.push(4 + p * 2);
  objects.push(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (let p = 0; p < pageCount; p += 1) {
    const slice = invoices.slice(p * perPage, (p + 1) * perPage);
    const cmds = [];
    cmds.push(`BT /F1 12 Tf 36 ${pageHeight - 36} Td (SSP Expense Pack - ${layout} - Page ${p + 1}/${pageCount}) Tj ET`);
    slice.forEach((inv, idx) => {
      let x = 36;
      let y = pageHeight - 60;
      let w = pageWidth - 72;
      let h = (pageHeight - 108) / 2 - 12;
      if (layout === '4-up') {
        w = (pageWidth - 84) / 2;
        h = (pageHeight - 108) / 2 - 12;
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        x = 36 + col * (w + 12);
        y = pageHeight - 60 - row * (h + 12);
      } else if (layout === '2-up-landscape') {
        w = (pageWidth - 84) / 2;
        h = pageHeight - 96;
        x = 36 + idx * (w + 12);
        y = pageHeight - 60;
      } else {
        y = pageHeight - 60 - idx * (h + 12);
      }
      const bottomY = y - h;
      cmds.push(`0.8 w ${x.toFixed(1)} ${bottomY.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re S`);
      const lines = [
        `Invoice No: ${inv.invoiceNo}${inv.invoiceCode ? ` (Code: ${inv.invoiceCode})` : ''}`,
        `Date: ${inv.issueDate || 'N/A'} | Amount: CNY ${inv.amountFormatted}${inv.isRedInk ? ' [RED-INK]' : ''}`,
        `Format: ${inv.format.toUpperCase()} | File: ${inv.filename}`,
        `SHA-256: ${inv.sha256.slice(0, 24)}...`,
      ];
      lines.forEach((line, li) => {
        cmds.push(`BT /F1 10 Tf ${(x + 12).toFixed(1)} ${(y - 24 - li * 18).toFixed(1)} Td (${escapePdfAscii(line)}) Tj ET`);
      });
    });
    const stream = cmds.join('\n');
    const contentObjNum = 5 + p * 2;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`);
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const buf = Buffer.from(pdf, 'utf8');
  await atomicWriteFile(resolved, buf);
  return {
    outputPath: sandbox.toRelative(resolved),
    pageCount,
    layout,
    sizeBytes: buf.length,
  };
}

function neutralizeCsvFormula(val, { allowNegativeNumber = false } = {}) {
  const s = String(val ?? '');
  if (s.length === 0) return s;
  if (/^[=+@\t\r]/.test(s)) {
    return `'${s}`;
  }
  if (s.startsWith('-')) {
    if (allowNegativeNumber && /^-\d+(?:\.\d+)?$/.test(s)) {
      return s;
    }
    return `'${s}`;
  }
  return s;
}

function csvCell(val, opts) {
  const safe = neutralizeCsvFormula(val, opts);
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

export async function generateReimbursementSheet(dedup, outputPath, sandbox) {
  const resolved = sandbox.resolve(outputPath, { mustExist: false, allowRoot: false });
  const header = ['序号', '发票代码', '发票号码', '开票日期', '费用类别', '销方名称', '价税合计(元)', '红字票', '源文件'];
  const rows = [header.join(',')];
  dedup.uniqueInvoices.forEach((inv, idx) => {
    rows.push(
      [
        csvCell(String(idx + 1)),
        csvCell(inv.invoiceCode),
        csvCell(inv.invoiceNo),
        csvCell(inv.issueDate),
        csvCell(inv.category),
        csvCell(inv.sellerName),
        csvCell(inv.amountFormatted, { allowNegativeNumber: true }),
        csvCell(inv.isRedInk ? '是' : '否'),
        csvCell(inv.filename),
      ].join(',')
    );
  });
  rows.push(
    [
      csvCell('合计'),
      csvCell(''),
      csvCell(''),
      csvCell(''),
      csvCell(''),
      csvCell(''),
      csvCell(dedup.netTotalFormatted, { allowNegativeNumber: true }),
      csvCell(''),
      csvCell(`${dedup.uniqueInvoices.length} 张`),
    ].join(',')
  );

  // UTF-8 BOM ensures Excel opens CJK headers cleanly without mojibake.
  const csvContent = '\ufeff' + rows.join('\r\n') + '\r\n';
  await atomicWriteFile(resolved, csvContent);
  return {
    outputPath: sandbox.toRelative(resolved),
    rowCount: dedup.uniqueInvoices.length,
    netTotalFen: dedup.netTotalFen,
    netTotalFormatted: dedup.netTotalFormatted,
  };
}
