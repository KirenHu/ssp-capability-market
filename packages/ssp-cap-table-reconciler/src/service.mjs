/**
 * SSP Service Adapter for ssp-cap-table-reconciler
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import {
  buildWorkbook,
  ingestToTable,
  parseYaml,
  reconcile,
  ReconcileError,
  renderMarkdown,
} from './core/reconcile-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function scanRowsPromptInjection(rows, sideLabel, sandbox, flags) {
  for (let i = 0; i < Math.min(rows.length, 200); i += 1) {
    const row = rows[i];
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string' && v.length >= 10) {
        const chk = sandbox.sanitizeUntrustedText(v, { field: `${sideLabel}[${i}].${k}` });
        if (chk.flagged) flags.push(...chk.flags);
      }
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('reconcile_tables', async (args, { sandbox }) => {
      if (!args || typeof args.file_a !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: file_a');
      }
      // Always validate sandbox paths FIRST so traversal throws E_SANDBOX_VIOLATION immediately
      const pathA = sandbox.resolve(args.file_a, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(pathA);
      const statA = fs.statSync(pathA);

      if (statA.isDirectory() && !args.file_b && !args.config) {
        const tables = fs.readdirSync(pathA).filter((f) => /\.(csv|tsv|xlsx|xlsm|docx)$/i.test(f)).sort();
        return {
          summary: {
            mode: 'directory_probe',
            rowsA: 0,
            rowsB: 0,
            matched: 0,
            onlyA: 0,
            onlyB: 0,
            duplicateKeys: 0,
            errors: 0,
            warnings: 0,
            infos: 0,
            tables_found: tables,
          },
          finding_count: 0,
          findings: [],
          warnings: [],
          prompt_injection_flags: [],
        };
      }

      if (typeof args.file_b !== 'string' || !args.file_b.trim()) {
        throw new ReconcileError('Missing required string parameter: file_b');
      }
      const pathB = sandbox.resolve(args.file_b, { mustExist: true, allowRoot: false });
      sandbox.assertNoSymlinkEscape(pathB);

      let outDiffAbs = null;
      if (args.out_diff_xlsx !== undefined && args.out_diff_xlsx !== null && args.out_diff_xlsx !== '') {
        if (typeof args.out_diff_xlsx !== 'string') throw new ReconcileError('out_diff_xlsx must be a string');
        outDiffAbs = sandbox.resolve(args.out_diff_xlsx, { mustExist: false, allowRoot: false });
      }

      if (args.config === undefined || args.config === null || args.config === '') {
        throw new ReconcileError('Missing required parameter: config');
      }
      let cfg;
      if (typeof args.config === 'string') {
        cfg = parseYaml(args.config);
      } else if (typeof args.config === 'object' && !Array.isArray(args.config)) {
        cfg = args.config;
      } else {
        throw new ReconcileError('config must be a YAML string or JSON object');
      }

      if (!cfg?.a?.table || !cfg?.b?.table || !Array.isArray(cfg?.a?.keys) || !Array.isArray(cfg?.b?.keys)) {
        throw new ReconcileError('Reconcile config requires a.table, a.keys[], b.table, b.keys[]');
      }
      if (!Array.isArray(cfg.compare)) {
        cfg = { ...cfg, compare: [] };
      }

      const bufA = fs.readFileSync(pathA);
      const bufB = fs.readFileSync(pathB);
      const resA = ingestToTable(bufA, pathA);
      const resB = ingestToTable(bufB, pathB);
      if (!resA.ok || !resA.table) {
        throw new ReconcileError(`Failed to parse file_a (${sandbox.toRelative(pathA)}): ${resA.error || 'unknown error'}`);
      }
      if (!resB.ok || !resB.table) {
        throw new ReconcileError(`Failed to parse file_b (${sandbox.toRelative(pathB)}): ${resB.error || 'unknown error'}`);
      }

      const flags = [];
      scanRowsPromptInjection(resA.table.rows, 'file_a', sandbox, flags);
      scanRowsPromptInjection(resB.table.rows, 'file_b', sandbox, flags);

      const result = reconcile(
        { [cfg.a.table]: resA.table, [cfg.b.table]: resB.table },
        cfg
      );
      const relA = sandbox.toRelative(pathA);
      const relB = sandbox.toRelative(pathB);
      const markdown = renderMarkdown(result, cfg, { a: relA, b: relB });

      let outDiffRel;
      if (outDiffAbs) {
        const wb = buildWorkbook(result, cfg);
        fs.mkdirSync(path.dirname(outDiffAbs), { recursive: true });
        fs.writeFileSync(outDiffAbs, wb);
        outDiffRel = sandbox.toRelative(outDiffAbs);
      }

      return {
        summary: result.summary,
        finding_count: result.findings.length,
        findings: result.findings,
        warnings: result.warnings,
        markdown,
        ...(outDiffRel ? { out_diff_xlsx: outDiffRel } : {}),
        prompt_injection_flags: flags,
      };
    }),
  ];
}
