/**
 * SSP Service Adapter for ssp-cap-prisma-review-ledger
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseImport } from './core/import.js';
import { SrRuntime } from './core/runtime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function makeRuntime(dataDir) {
  return new SrRuntime({ config: { root: path.join(dataDir, 'ledger') } });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('prisma_init_and_import', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      let importText = typeof args?.import_content === 'string' ? args.import_content : '';
      if (!importText && args?.import_path) {
        const abs = sandbox.resolve(args.import_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(abs).isDirectory()) {
          const files = fs.readdirSync(abs).filter((f) => /\.(ris|bib|json|csv)$/i.test(f));
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files };
        }
        importText = fs.readFileSync(abs, 'utf8');
      }

      const rt = makeRuntime(dataDir);
      const ledger = rt.ledger();
      const existing = await ledger.review();
      let parsedRecords = [];
      let detectedFormat = args?.format || null;
      if (importText.trim()) {
        const parsed = parseImport(importText, args?.format);
        parsedRecords = parsed.records || [];
        detectedFormat = parsed.format || detectedFormat;
      }

      const proto = (args?.protocol && typeof args.protocol === 'object') ? args.protocol : {};
      const title = proto.title || existing?.title || 'Systematic Review';
      const sourceName = args?.source_name || (args?.import_path ? path.basename(args.import_path) : 'import');
      const initReq = {
        ...proto,
        title,
        ...(parsedRecords.length > 0 ? {
          records: parsedRecords,
          identification: [
            ...(existing?.identification || []),
            { source: sourceName, count: parsedRecords.length },
          ],
        } : {}),
      };
      const res = await rt.init(initReq);
      return { ...res, detected_format: detectedFormat, raw_parsed_count: parsedRecords.length };
    }),

    mkTool('prisma_screen_record', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const rt = makeRuntime(dataDir);
      return await rt.screen({
        recordId: args.record_id,
        stage: args.stage,
        decision: args.decision,
        reviewer: args.reviewer || 'reviewer-1',
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
      });
    }),

    mkTool('prisma_compute_flow_and_verify', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      const rt = makeRuntime(dataDir);
      const res = await rt.prisma();
      // Also cross-verify ledger decisions/records hash integrity against audit events!
      const ledger = rt.ledger();
      const integrity = await ledger.integrity();
      return {
        ...res,
        integrity,
        chain_valid: Boolean(integrity?.ok),
      };
    }),
  ];
}
