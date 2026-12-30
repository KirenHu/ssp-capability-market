/**
 * SSP Service Adapter for ssp-cap-regex-redos-stress-auditor
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stressTestRegex } from './core/profiler.mjs';
import { analyzeRegexStructure, extractRegexesFromSource, isSupportedRegexSource } from './core/scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const MAX_SCAN_FILES = 500;
const MAX_FILE_BYTES = 1024 * 1024;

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

function collectFiles(dirAbs, sandbox, out = [], skipped = []) {
  if (out.length >= MAX_SCAN_FILES) return;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const ent of entries) {
    if (out.length >= MAX_SCAN_FILES) break;
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue;
    const full = path.join(dirAbs, ent.name);
    try {
      sandbox.assertNoSymlinkEscape(full);
    } catch {
      skipped.push({ path: sandbox.toRelative(full), reason: 'out_of_sandbox_symlink' });
      continue;
    }
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      collectFiles(full, sandbox, out, skipped);
    } else if (st.isFile() && isSupportedRegexSource(full)) {
      if (st.size > MAX_FILE_BYTES) {
        skipped.push({ path: sandbox.toRelative(full), reason: 'exceeds_1mb_limit' });
      } else {
        out.push(full);
      }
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
    mkTool('redos_stress_regex', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.pattern !== 'string') {
        const err = new Error('Missing required string parameter: pattern');
        err.code = 'E_INVALID_INPUT';
        throw err;
      }
      return await stressTestRegex({
        pattern: args.pattern,
        flags: typeof args.flags === 'string' ? args.flags : '',
        timeoutMs: args.timeout_ms ?? 220,
        steps: args.steps ?? [8, 14, 20, 25],
      });
    }),

    mkTool('redos_scan_repository', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.target_dir !== 'string') {
        throw new Error('Missing required string parameter: target_dir');
      }
      const absTarget = sandbox.resolve(args.target_dir, { mustExist: true, allowRoot: true });
      const st = fs.statSync(absTarget);
      const files = [];
      const skipped = [];
      if (st.isFile()) {
        if (st.size <= MAX_FILE_BYTES) files.push(absTarget);
      } else {
        collectFiles(absTarget, sandbox, files, skipped);
      }
      const findings = [];
      const probeHigh = args.probe_high_risk === true;
      const timeoutMs = args.timeout_ms ?? 200;
      for (const f of files) {
        const rel = sandbox.toRelative(f);
        const content = fs.readFileSync(f, 'utf8');
        const extracted = extractRegexesFromSource(rel, content);
        for (const item of extracted) {
          const analysis = analyzeRegexStructure(item.pattern, item.flags);
          const rec = {
            file: rel,
            line: item.line,
            pattern: item.pattern,
            flags: item.flags,
            risk: analysis.risk,
            findings: analysis.findings,
          };
          if (probeHigh && (analysis.risk === 'high' || analysis.risk === 'critical' || analysis.findings.length > 0)) {
            rec.probe = await stressTestRegex({ pattern: item.pattern, flags: item.flags, timeoutMs, steps: [8, 14, 20, 25] });
          }
          findings.push(rec);
        }
      }
      return {
        target_dir: sandbox.toRelative(absTarget),
        files_scanned: files.length,
        regex_count: findings.length,
        high_risk_count: findings.filter((x) => x.risk === 'high' || x.risk === 'critical' || x.findings.length > 0).length,
        findings,
        skipped,
      };
    }),
  ];
}
