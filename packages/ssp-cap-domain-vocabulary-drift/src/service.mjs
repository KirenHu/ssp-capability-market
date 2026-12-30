/**
 * SSP Service Adapter for ssp-cap-domain-vocabulary-drift
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliError,
  DETECTOR_IDS,
  hasErrors,
  liveConfig,
  loadVocabulary,
  scanWorkspace,
} from './core/cli.js';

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

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('vocab_drift_scan', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.repo_dir !== 'string') {
        throw new Error('Missing required string parameter: repo_dir');
      }
      const absRepo = sandbox.resolve(args.repo_dir, { mustExist: true, allowRoot: true });
      if (!args.vocabulary_path) {
        return { ok: true, mode: 'directory_probe', workspace: sandbox.toRelative(absRepo), findings: [] };
      }
      const absVocab = sandbox.resolve(args.vocabulary_path, { mustExist: false, allowRoot: false });
      const vocabRel = path.relative(absRepo, absVocab);
      const state = await loadVocabulary(absRepo, absVocab);
      const errors = state.issues.filter((i) => i.severity === 'error');
      if (hasErrors(state.issues)) {
        const err = new CliError('invalid-vocabulary', `Vocabulary file ${sandbox.toRelative(absVocab)} has validation errors.`, errors);
        throw err;
      }
      if (!state.exists) {
        const err = new CliError('vocabulary-missing', `Vocabulary file ${sandbox.toRelative(absVocab)} does not exist.`);
        throw err;
      }
      const defaults = liveConfig(undefined);
      const detectors = Array.isArray(args.detectors) && args.detectors.length > 0 ? args.detectors : DETECTOR_IDS;
      const minConfidence = args.min_confidence || defaults.minConfidence;
      const summary = await scanWorkspace({
        root: absRepo,
        document: state.document,
        citationStyle: 'file:line',
        timeoutMs: defaults.timeoutMs,
        maxFindings: defaults.maxFindings,
        maxFileBytes: defaults.maxFileBytes,
        maxFiles: defaults.maxFiles,
        detectors,
        minConfidence,
      });
      const counts = Object.fromEntries(DETECTOR_IDS.map((d) => [d, 0]));
      for (const f of summary.findings) counts[f.detector] = (counts[f.detector] ?? 0) + 1;
      return {
        ok: true,
        workspace: sandbox.toRelative(absRepo),
        vocabulary_file: vocabRel.startsWith('..') ? sandbox.toRelative(absVocab) : vocabRel,
        mode: args.mode || 'all',
        scanned: {
          files: summary.filesScanned,
          skipped: summary.filesSkipped,
          bytes: summary.bytesScanned,
          duration_ms: summary.durationMs,
        },
        counts,
        total: summary.findings.length,
        findings: summary.findings,
      };
    }),
  ];
}
