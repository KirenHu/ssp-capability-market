import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importRecords, recordIdOf } from './core/lib/formats.js';
import { validateRecords } from './core/lib/validate.js';
import { formatCitation } from './core/lib/cite.js';
import { formatCnkiGbtCitation } from './core/lib/v2-gbt2025-cnki.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function parseBibtex(text) {
  const entries = [];
  const re = /@(\w+)\s*\{\s*([^,]+),([\s\S]*?)\n\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const rawType = m[1].toLowerCase();
    const fields = {};
    const fRe = /(\w+)\s*=\s*(?:\{([^}]*)\}|"([^"]*)"|(\d+))/g;
    let fm;
    while ((fm = fRe.exec(m[3])) !== null) {
      fields[fm[1].toLowerCase()] = (fm[2] ?? fm[3] ?? fm[4] ?? '').trim();
    }
    const authors = fields.author ? fields.author.split(/\s+and\s+/i).map((s) => s.trim()).filter(Boolean) : [];
    const title = fields.title || '';
    const year = fields.year ? Number(fields.year) : undefined;
    const rec = {
      recordId: recordIdOf({ title, authors, year }),
      type: rawType === 'article' ? 'journal' : rawType === 'book' ? 'book' : rawType.includes('thesis') ? 'thesis' : 'other',
      title,
      authors,
      journal: fields.journal || fields.booktitle || fields.publisher,
      year: Number.isFinite(year) ? year : undefined,
      volume: fields.volume,
      issue: fields.number,
      pages: fields.pages,
      doi: fields.doi,
      language: /[\u4e00-\u9fff]/.test(title) ? 'zh' : 'en',
    };
    entries.push(rec);
  }
  return entries;
}

function parseCnkiRefworks(text) {
  const blocks = text.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const out = [];
  for (const blk of blocks) {
    const map = {};
    for (const line of blk.split('\n')) {
      const m = /^([A-Z0-9]{2})\s+(.+)$/.exec(line.trim());
      if (!m) continue;
      if (!map[m[1]]) map[m[1]] = [];
      map[m[1]].push(m[2].trim());
    }
    const title = map.T1?.[0] || map.TI?.[0] || '';
    if (!title) continue;
    const authors = (map.A1 || map.AU || []).flatMap((a) => a.split(/[;；,，]/).map((s) => s.trim()).filter(Boolean));
    const year = map.YR?.[0] ? Number(map.YR[0]) : undefined;
    out.push({
      recordId: recordIdOf({ title, authors, year }),
      type: /thesis|学位/i.test(map.RT?.[0] || '') ? 'thesis' : 'journal',
      title,
      authors,
      journal: map.JF?.[0] || map.JO?.[0],
      year: Number.isFinite(year) ? year : undefined,
      volume: map.VO?.[0],
      issue: map.IS?.[0],
      pages: map.OP?.[0] || map.SP?.[0],
      doi: map.DO?.[0],
      language: /[\u4e00-\u9fff]/.test(title) ? 'zh' : 'en',
    });
  }
  return out;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('parse_and_validate_cn_bibliography', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let text = args?.content;
      if (typeof args?.file_path === 'string') {
        const abs = sandbox.resolve(args.file_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { records: [], issues: [], has_errors: false, directory: sandbox.toRelative(abs) };
        }
        text = fs.readFileSync(abs, 'utf8');
      }
      if (typeof text !== 'string') {
        if (Array.isArray(args?.records)) {
          const val = validateRecords(args.records);
          return { records: args.records, issues: val.issues, has_errors: !val.ok };
        }
        throw new Error('Provide content, file_path, or records.');
      }
      const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const fmt = args?.format || 'auto';
      let records;
      if (fmt === 'bibtex' || (fmt === 'auto' && /^\s*@\w+\s*\{/m.test(clean))) {
        records = parseBibtex(clean);
      } else if (fmt === 'cnki' || (fmt === 'auto' && /^RT\s+/m.test(clean) && /^T1\s+/m.test(clean))) {
        records = parseCnkiRefworks(clean);
      } else {
        const imported = importRecords(clean, fmt === 'noteexpress' ? 'labeled' : fmt);
        records = Array.isArray(imported) ? imported : (imported.records || []);
      }
      const val = validateRecords(records);
      return { records, issues: val.issues, has_errors: !val.ok };
    }),

    mk('format_gbt7714_citations', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!Array.isArray(args?.records)) throw new Error('records array is required.');
      const style = args.style || 'gbt7714-2025';
      const citations = args.records.map((rec, idx) => {
        if (style === 'apa') {
          return formatCitation(rec, { style: 'apa' });
        }
        if (style === 'gbt7714-2025') {
          return formatCnkiGbtCitation(rec, '2025').citation;
        }
        return formatCitation(rec, { style: 'gbt7714-numeric', startIndex: idx + 1 });
      });
      return { style, citations };
    }),
  ];
}
