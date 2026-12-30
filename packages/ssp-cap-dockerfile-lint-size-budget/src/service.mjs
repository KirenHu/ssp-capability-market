import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintReport, budgetReport, baseReport, contextReport, explainReport } from './core/lib/engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function resolveTarget(input, dataDir, sandbox) {
  const ctxDir = input.context_dir
    ? sandbox.resolve(input.context_dir, { mustExist: false, allowRoot: true })
    : dataDir;
  if (!input.dockerfile_path) {
    return { root: ctxDir, file: undefined };
  }
  const dfAbs = sandbox.resolve(input.dockerfile_path, { mustExist: false, allowRoot: true });
  if (fs.existsSync(dfAbs)) {
    sandbox.assertNoSymlinkEscape(dfAbs);
    if (fs.statSync(dfAbs).isDirectory()) {
      return { root: dfAbs, file: undefined };
    }
    return { root: input.context_dir ? ctxDir : path.dirname(dfAbs), file: dfAbs };
  }
  return { root: ctxDir, file: dfAbs };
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
    mk('dockerfile_lint', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const { root, file } = resolveTarget(input, dataDir, sandbox);
      const report = await lintReport({ root, file });
      const text = report.dockerfile && fs.existsSync(report.dockerfile) && fs.statSync(report.dockerfile).isFile()
        ? fs.readFileSync(report.dockerfile, 'utf8')
        : '';
      const pi = sandbox.sanitizeUntrustedText(text, { field: 'dockerfile' });
      const sevRank = { high: 3, medium: 2, low: 1 };
      let gatePassed = report.ok;
      if (input.fail_on && sevRank[input.fail_on]) {
        const minR = sevRank[input.fail_on];
        gatePassed = !(report.findings || []).some((f) => (sevRank[f.severity] || 0) >= minR);
      }
      return {
        ...report,
        gate_passed: gatePassed,
        prompt_injection_flags: pi.flags,
      };
    }),

    mk('dockerfile_size_budget', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const { root, file } = resolveTarget(input, dataDir, sandbox);
      const budgetBytes = input.budget_mb !== undefined ? Math.round(Number(input.budget_mb) * 1024 * 1024) : undefined;
      return budgetReport({ root, file, budgetBytes });
    }),

    mk('dockerfile_context_and_base_audit', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const action = input.action || 'explain';
      if (action === 'explain') {
        return explainReport({ rule: input.rule_id });
      }
      const { root, file } = resolveTarget(input, dataDir, sandbox);
      if (action === 'base') return baseReport({ root, file });
      if (action === 'context') return contextReport({ root, file });
      throw new Error(`Unsupported action: ${action}`);
    }),
  ];
}
