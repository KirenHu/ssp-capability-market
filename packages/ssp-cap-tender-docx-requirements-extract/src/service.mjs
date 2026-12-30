import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_NAME,
  RULES_VERSION,
  TenderError,
  VERSION,
  buildPack,
  extract,
  rawDocxText,
  readCopies,
  readCount,
  renderMarkdown,
  renderPack,
} from './core/lib/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const MAX_DOCX_BYTES = 32 * 1024 * 1024;

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('extract_tender_docx_requirements', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.docx_path !== 'string') throw new Error('docx_path is required.');
      const abs = sandbox.resolve(args.docx_path, { mustExist: true });
      if (fs.statSync(abs).isDirectory()) {
        return { found_count: 0, missing_count: 0, composition_count: 0, items: [], markdown: '', directory: sandbox.toRelative(abs) };
      }
      const st = fs.statSync(abs);
      if (st.size > MAX_DOCX_BYTES) {
        throw new TenderError(`DOCX file exceeds 32 MiB limit (${st.size} bytes)`);
      }
      const buffer = fs.readFileSync(abs);
      // Enforce bounded raw XML inflation FIRST so ZIP bombs fail fast with TenderError
      const rawText = rawDocxText(buffer);
      const extraction = extract(buffer, abs);
      const found = extraction.items.filter((item) => item.value !== '');
      const relPath = sandbox.toRelative(abs);
      const mode = args.mode || 'pack';
      if (mode === 'summary') {
        return {
          found_count: found.length,
          missing_count: extraction.items.length - found.length,
          composition_count: extraction.composition.length,
          items: extraction.items,
          markdown: renderMarkdown(extraction, relPath),
        };
      }
      const header = {};
      for (const item of found) header[item.label] = item.value;
      const pack = buildPack(
        extraction.paragraphs,
        header,
        { path: relPath, role: '主文件' },
        { plugin: PLUGIN_NAME, version: VERSION, rulesVersion: RULES_VERSION },
        rawText
      );
      return {
        found_count: found.length,
        missing_count: extraction.items.length - found.length,
        composition_count: extraction.composition.length,
        items: extraction.items,
        requirements_pack: pack,
        markdown: renderPack(pack, relPath),
      };
    }),

    mk('inspect_tender_copy_counts', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!args || typeof args.text !== 'string') throw new Error('text is required.');
      const copies = readCopies(args.text);
      const single = readCount(args.text);
      return {
        original: copies?.original ?? single ?? null,
        duplicate: copies?.duplicate ?? null,
        raw: args.text,
        parsed: copies || null,
      };
    }),
  ];
}
