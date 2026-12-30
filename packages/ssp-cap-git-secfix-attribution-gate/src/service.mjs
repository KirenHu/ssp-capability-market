import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGateReport, validateFindings, verifyFinding } from './core/src/gate.js';
import { collectDependencyFacts, detectManifest } from './core/src/facts/deps.js';
import { collectCoverageFacts } from './core/src/facts/coverage.js';
import { collectHistoryFacts } from './core/src/facts/history.js';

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

function scanAntiBypass(repoDir) {
  const flags = [];
  const patterns = [
    { id: 'TEST_SKIP_BYPASS', re: /\b(?:test|it|describe)\.skip\s*\(/ },
    { id: 'LINT_DISABLE_BYPASS', re: /eslint-disable(?:-next-line)?\b|@ts-nocheck\b|#\s*noqa\b/ },
  ];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && /\.(?:[cm]?js|[cm]?ts|py)$/.test(e.name)) {
        const lines = fs.readFileSync(full, 'utf8').split('\n');
        lines.forEach((ln, idx) => {
          for (const p of patterns) {
            if (p.re.test(ln)) {
              flags.push({
                rule: p.id,
                file: path.relative(repoDir, full).replace(/\\/g, '/'),
                line: idx + 1,
                snippet: ln.trim().slice(0, 120),
              });
            }
          }
        });
      }
    }
  };
  walk(repoDir);
  return flags;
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
    mk('evaluate_secfix_gate', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);

      if (input.out_path) {
        sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
      }
      const antiBypass = scanAntiBypass(repoDir);

      if (input.contract === undefined || input.contract === null) {
        return { ok: true, empty: true, anti_bypass_flags: antiBypass, exec_disabled: true };
      }

      let result;
      if (typeof input.contract === 'string') {
        const parsed = parseGateReport(input.contract);
        const validated = validateFindings(parsed.findings);
        const verifications = [];
        for (const f of parsed.findings) {
          if (f.reproduce) {
            verifications.push({ finding: f.number, ...(await verifyFinding(f)) });
          }
        }
        const downgraded = validated.filter((v) => v.downgraded).length + parsed.unparseable.length;
        result = {
          ok: downgraded === 0 && antiBypass.length === 0,
          exec_disabled: true,
          findings: validated,
          unparseable: parsed.unparseable,
          downgraded,
          reproduce_checks: verifications,
          anti_bypass_flags: antiBypass,
        };
      } else if (typeof input.contract === 'object') {
        const c = input.contract;
        const errors = [];
        if (c.reproduce) {
          const check = await verifyFinding({ reproduce: c.reproduce });
          result = {
            ok: false,
            exec_disabled: true,
            reproduce_check: check,
            anti_bypass_flags: antiBypass,
            errors: ['Reproduce command execution is disabled (--allow-exec permanently off)'],
          };
        } else {
          if (typeof c.report_text === 'string') {
            const parsed = parseGateReport(c.report_text);
            const validated = validateFindings(parsed.findings);
            const downgraded = validated.filter((v) => v.downgraded).length + parsed.unparseable.length;
            result = { ok: downgraded === 0 && antiBypass.length === 0, exec_disabled: true, findings: validated, downgraded, anti_bypass_flags: antiBypass };
          } else {
            if (!c.claim && !c.findings) errors.push('Invalid contract: missing required report_text, findings, or claim');
            result = { ok: errors.length === 0 && antiBypass.length === 0, exec_disabled: true, errors, anti_bypass_flags: antiBypass };
          }
        }
      } else {
        result = { ok: false, exec_disabled: true, errors: ['Malformed contract: expected string or object'], anti_bypass_flags: antiBypass };
      }

      if (input.out_path) {
        const outAbs = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, JSON.stringify(result, null, 2) + '\n', 'utf8');
        result.out_path = sandbox.toRelative(outAbs);
      }
      return result;
    }),

    mk('analyze_code_deps_and_coverage', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);

      const detected = await detectManifest(repoDir);
      const depsResult = await collectDependencyFacts({
        cwd: repoDir,
        deps: Array.isArray(input.deps) ? input.deps : [],
      });

      let coverageResult = null;
      if (input.coverage_path) {
        const covAbs = sandbox.resolve(input.coverage_path, { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(covAbs);
        coverageResult = await collectCoverageFacts({
          coverageFile: covAbs,
          targets: Array.isArray(input.targets) ? input.targets : [],
          source: repoDir,
        });
      }

      // Gracefully attempt history attribution; degrade cleanly to UNMEASURED if git binary or .git is absent
      let historyResult;
      if (!fs.existsSync(path.join(repoDir, '.git'))) {
        historyResult = { status: 'UNMEASURED', measured: false, reason: 'No .git repository found in repo_dir' };
      } else {
        try {
          const h = await collectHistoryFacts({ cwd: repoDir, base: 'HEAD~1', head: 'HEAD' });
          historyResult = { status: h.measured ? 'MEASURED' : 'UNMEASURED', ...h };
        } catch (err) {
          historyResult = { status: 'UNMEASURED', measured: false, reason: err?.message || 'git binary unavailable' };
        }
      }

      return {
        ok: true,
        manifest_detected: detected,
        deps: depsResult,
        coverage: coverageResult,
        history: historyResult,
      };
    }),
  ];
}
