import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCoverageFile, loadCoverage, summarize, ranges, MAX_FILES, MAX_WORST, MAX_GAP_RANGES } from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('coverage_report_summary', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const reportPath = input.report_path ?? '.';
      const abs = sandbox.resolve(reportPath, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(abs);
      if (fs.statSync(abs).isDirectory()) {
        const discovered = await discoverCoverageFile(abs, dataDir);
        if (!discovered) {
          return {
            ok: true,
            found: false,
            format: null,
            linePercent: 0,
            coveredLines: 0,
            totalLines: 0,
            fileCount: 0,
            files: [],
            worst: [],
          };
        }
      }
      const loaded = await loadCoverage(abs, input.format || 'auto', dataDir);
      const sum = summarize(loaded.files);
      const maxFiles = Math.min(MAX_FILES, Number(input.max_files) || MAX_FILES);
      const maxWorst = Math.min(MAX_WORST, Number(input.max_worst) || MAX_WORST);
      const cleanFiles = sum.files.slice(0, maxFiles).map(({ _uncovered, ...rest }) => rest);
      const worst = sum.files.slice(0, maxWorst).map(({ _uncovered, ...rest }) => rest);
      return {
        ok: true,
        found: true,
        format: loaded.format,
        reportFile: sandbox.toRelative(loaded.file),
        linePercent: sum.linePercent,
        coveredLines: sum.coveredLines,
        totalLines: sum.totalLines,
        fileCount: sum.files.length,
        files: cleanFiles,
        worst,
      };
    }),

    mk('coverage_file_gaps', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      if (typeof input.report_path !== 'string' || typeof input.file !== 'string') {
        throw new Error('Missing required parameters: report_path and file');
      }
      const abs = sandbox.resolve(input.report_path, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(abs);
      const loaded = await loadCoverage(abs, input.format || 'auto', dataDir);
      const sum = summarize(loaded.files);
      const query = input.file.replace(/\\/g, '/');
      let matches = sum.files.filter((f) => f.file.replace(/\\/g, '/') === query);
      if (matches.length === 0) {
        matches = sum.files.filter((f) => f.file.replace(/\\/g, '/').endsWith('/' + query) || f.file.replace(/\\/g, '/').includes(query));
      }
      if (matches.length === 0) {
        throw Object.assign(new Error(`No coverage record matches file: ${input.file}`), { code: 'E_FILE_NOT_FOUND' });
      }
      if (matches.length > 1) {
        const candidates = matches.map((m) => m.file);
        throw Object.assign(
          new Error(`Ambiguous file query "${input.file}" matched ${matches.length} files: ${candidates.join(', ')}`),
          { code: 'E_AMBIGUOUS_FILE', candidates }
        );
      }
      const target = matches[0];
      const uncoveredRanges = ranges(target._uncovered).slice(0, MAX_GAP_RANGES);
      return {
        ok: true,
        format: loaded.format,
        file: target.file,
        linePercent: target.linePercent,
        coveredLines: target.coveredLines,
        totalLines: target.totalLines,
        uncoveredLineCount: target.uncoveredLineCount,
        uncoveredRanges,
      };
    }),
  ];
}
