/**
 * SSP Service Adapter for ssp-cap-crm-customer-data-ops
 */
import './lib/quiet_sqlite.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { Datasets, CrmError } from './core/lib/core/store.js';
import { readFeishuBase } from './core/lib/core/feishu.js';
import { queryVocabulary } from './core/lib/core/analysis.js';
import { getPreset } from './core/lib/core/presets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertSafeDatasetName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'dataset_name must be a non-empty string');
  }
  const s = name.trim();
  if (s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0') || s.startsWith('.')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Illegal dataset_name containing path traversal characters: ${name}`);
  }
  return s;
}

function createStore(dataDir) {
  return new Datasets({
    documentsDir: dataDir,
    readFeishu: readFeishuBase,
  });
}

async function findDatasetByNameOrId(store, nameOrId) {
  const list = await store.list();
  return list.find((d) => d.id === nameOrId || d.name === nameOrId) || null;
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
    mkTool('crm_ingest_and_profile', async (args, { dataDir, sandbox }) => {
      const a = args && typeof args === 'object' ? args : {};

      // Validate input_dir FIRST if supplied so traversal throws E_SANDBOX_VIOLATION immediately
      let discoveredFiles = [];
      if (a.input_dir !== undefined && a.input_dir !== null && a.input_dir !== '') {
        if (typeof a.input_dir !== 'string') {
          throw new SandboxError('E_SANDBOX_VIOLATION', 'input_dir must be a string');
        }
        const dirAbs = sandbox.resolve(a.input_dir, { mustExist: true, allowRoot: true });
        sandbox.assertNoSymlinkEscape(dirAbs);
        if (!fs.statSync(dirAbs).isDirectory()) {
          throw new Error(`input_dir is not a directory: ${a.input_dir}`);
        }
        for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
          if (entry.isFile() && /\.(csv|xlsx|xls)$/i.test(entry.name)) {
            const full = path.join(dirAbs, entry.name);
            sandbox.assertNoSymlinkEscape(full);
            discoveredFiles.push(sandbox.toRelative(full));
          }
        }
        discoveredFiles.sort();
      }

      const inputPaths = Array.isArray(a.input_paths) ? a.input_paths : [];
      const allRelPaths = [...inputPaths, ...discoveredFiles];

      // Validate all input file paths strictly within sandbox
      const resolvedInputs = [];
      for (const rel of allRelPaths) {
        if (typeof rel !== 'string') {
          throw new SandboxError('E_SANDBOX_VIOLATION', 'Every entry in input_paths must be a string');
        }
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rel.trim())) {
          readFeishuBase(rel); // Throws E_OFFLINE_ONLY
        }
        const abs = sandbox.resolve(rel, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(abs);
        resolvedInputs.push({ rel: sandbox.toRelative(abs), abs });
      }

      // Clean empty-directory probe response (e.g. MCP smoke test { input_dir: '.' })
      if (resolvedInputs.length === 0 && !a.dataset_name) {
        return {
          dataset: 'default',
          dataset_id: null,
          profiles: [],
          discovered_files: [],
          suggested_as_of: null,
          warnings: [],
          prompt_injection_flags: [],
        };
      }

      const datasetName = assertSafeDatasetName(a.dataset_name || 'default');
      if (resolvedInputs.length === 0) {
        throw new Error('At least one input file path in input_paths or input_dir is required');
      }

      const preset = typeof a.preset === 'string' && a.preset.trim() ? a.preset.trim() : 'education';
      const store = createStore(dataDir);
      let existing = await findDatasetByNameOrId(store, datasetName);
      if (!existing) {
        existing = await store.create({ name: datasetName, preset });
      }
      const id = existing.id;

      const profiles = [];
      const allWarnings = [];
      const promptInjectionFlags = [];
      let latestDate = null;

      for (const item of resolvedInputs) {
        const bytes = fs.readFileSync(item.abs);
        const imported = await store.importFile(id, path.basename(item.abs), bytes);
        const fullProfile = await store.profile(id, imported.id);
        for (const sh of (fullProfile.sheets || [])) {
          for (const col of (sh.columns || [])) {
            for (const sample of (col.samples || []).slice(0, 10)) {
              if (typeof sample === 'string' && sample.length >= 8) {
                const chk = sandbox.sanitizeUntrustedText(sample, { field: `${item.rel}.${col.name}` });
                if (chk.flagged) promptInjectionFlags.push(...chk.flags);
              }
            }
            if (col.maxDate && (!latestDate || col.maxDate > latestDate)) {
              latestDate = col.maxDate;
            }
          }
          for (const w of (sh.warnings || [])) {
            allWarnings.push({ source: item.rel, sheet: sh.sheet, ...(typeof w === 'string' ? { message: w } : w) });
          }
        }
        profiles.push({
          source_id: imported.id,
          file: item.rel,
          encoding: imported.encoding,
          sheets: fullProfile.sheets,
        });
      }

      const suggestedAsOf = (typeof a.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.as_of))
        ? a.as_of
        : (latestDate || new Date().toISOString().slice(0, 10));

      if (typeof a.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.as_of)) {
        await store.setAsOf(id, a.as_of);
      }

      return {
        dataset: datasetName,
        dataset_id: id,
        preset,
        profiles,
        suggested_as_of: suggestedAsOf,
        warnings: allWarnings,
        prompt_injection_flags: promptInjectionFlags,
      };
    }),

    mkTool('crm_build_version_and_query', async (args, { dataDir }) => {
      if (!args || typeof args.dataset_name !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: dataset_name');
      }
      const datasetKey = assertSafeDatasetName(args.dataset_name);
      const store = createStore(dataDir);
      const found = await findDatasetByNameOrId(store, datasetKey);
      if (!found) {
        throw new CrmError('no-dataset', `Dataset not found: ${datasetKey}`);
      }
      const id = found.id;

      // Confirm as_of cutoff date
      const asOf = (typeof args.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.as_of))
        ? args.as_of
        : (found.asOf || new Date().toISOString().slice(0, 10));
      await store.setAsOf(id, asOf);

      // Save & finalize spec if supplied, or attempt presetFit if no spec finalized yet
      const stateBefore = await store.get(id);
      if (args.spec && typeof args.spec === 'object') {
        const draft = await store.saveSpecDraft(id, args.spec);
        await store.finalizeSpec(id, draft.revision);
      } else if (stateBefore.spec.current === null) {
        const fit = await store.presetFit(id);
        if (fit.ready && fit.drafts.length > 0) {
          const starter = await getPreset(stateBefore.preset, store.presetDir);
          const autoSpec = { ...starter, tables: fit.drafts };
          const draft = await store.saveSpecDraft(id, autoSpec);
          await store.finalizeSpec(id, draft.revision);
        } else {
          throw new CrmError('no-spec', 'Dataset has no finalized spec and presetFit did not auto-match; pass explicit spec object.');
        }
      }

      const buildRes = await store.build(id);
      const reconFull = await store.reconciliation(id, buildRes.version);
      const ctx = await store.analysisContext(id, buildRes.version);
      const vocab = queryVocabulary(ctx.spec);

      let queryResult = null;
      if (args.query && typeof args.query === 'object') {
        const qKind = args.query.kind;
        const qParams = args.query.params && typeof args.query.params === 'object' ? args.query.params : args.query;
        const executed = await store.query(id, qKind, qParams);
        queryResult = executed.result;
      }

      return {
        dataset_id: id,
        version: buildRes.version,
        gate: buildRes.gate,
        recon: reconFull.recon,
        problems: buildRes.problems || [],
        query_result: queryResult,
        vocabulary: vocab,
      };
    }),
  ];
}
