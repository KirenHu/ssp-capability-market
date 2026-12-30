import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNotebook, analyzeNotebook } from './core/lib/analyze.js';
import { buildCapture } from './core/lib/capture.js';
import { renderSarif, renderCardMarkdown } from './core/lib/report.js';
import { sanitizeNotebookCaptureCells } from './core/lib/v2-capture-sanitize.js';
import { VERSION } from './core/lib/version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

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
    mk('audit_jupyter_notebook', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let notebook;
      let capture = null;
      if (typeof args?.notebook_path === 'string') {
        const abs = sandbox.resolve(args.notebook_path, { mustExist: true });
        if (fs.statSync(abs).isDirectory()) {
          return { summary: { directory: sandbox.toRelative(abs), notebooks_found: 0 }, findings: [] };
        }
        const text = fs.readFileSync(abs, 'utf8');
        notebook = parseNotebook(text);
        const analysis = analyzeNotebook(notebook);
        capture = await buildCapture(path.dirname(abs), abs, analysis, new Date().toISOString());
        const out = {
          summary: {
            nbformat: analysis.nbformat ?? null,
            code_cells: analysis.counts?.code ?? analysis.codeCells ?? 0,
            finding_count: (analysis.issues || []).length,
            environment_files: capture.environment,
            capture_warnings: capture.warnings,
          },
          findings: analysis.issues || [],
          analysis,
          markdown: renderCardMarkdown(capture),
        };
        if (args.include_sarif) out.sarif = renderSarif(analysis, VERSION);
        return out;
      }
      if (args?.notebook_json !== undefined) {
        const rawText = typeof args.notebook_json === 'string' ? args.notebook_json : JSON.stringify(args.notebook_json);
        notebook = parseNotebook(rawText);
        const analysis = analyzeNotebook(notebook);
        const out = {
          summary: {
            nbformat: analysis.nbformat ?? null,
            code_cells: analysis.counts?.code ?? analysis.codeCells ?? 0,
            finding_count: (analysis.issues || []).length,
          },
          findings: analysis.issues || [],
          analysis,
        };
        if (args.include_sarif) out.sarif = renderSarif(analysis, VERSION);
        return out;
      }
      throw new Error('Provide notebook_path or notebook_json.');
    }),

    mk('sanitize_notebook_cell_secrets', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!Array.isArray(args?.cells)) throw new Error('cells string array is required.');
      const { sanitized, redactedCount } = sanitizeNotebookCaptureCells(args.cells.map(String));
      return { sanitized, redacted_count: redactedCount };
    }),
  ];
}
