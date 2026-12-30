/**
 * SSP Service Adapter for ssp-cap-prerelease-sast-secret-scanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SandboxError } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const SHIPSHIELD_BIN = path.join(PKG_ROOT, 'src', 'core', 'shipshield.cjs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function checkRepoSymlinks(dir, sandbox, visited = new Set(), depth = 0) {
  if (depth > 8) return;
  const realDir = fs.realpathSync(dir);
  if (visited.has(realDir)) return;
  visited.add(realDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    sandbox.assertNoSymlinkEscape(full);
    if (e.isDirectory() && !e.isSymbolicLink()) {
      checkRepoSymlinks(full, sandbox, visited, depth + 1);
    }
  }
}

function scanCommentPromptInjections(dir, sandbox, flags, depth = 0) {
  if (depth > 3 || flags.length >= 20) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      scanCommentPromptInjections(full, sandbox, flags, depth + 1);
    } else if (e.isFile() && /\.(js|mjs|cjs|ts|tsx|py|go|json|ya?ml|toml|md)$/i.test(e.name)) {
      try {
        const st = fs.statSync(full);
        if (st.size > 0 && st.size <= 262144) {
          const text = fs.readFileSync(full, 'utf8');
          const chk = sandbox.sanitizeUntrustedText(text, { field: sandbox.toRelative(full), maxLength: 16384 });
          if (chk.flagged) flags.push(...chk.flags);
        }
      } catch {
        // Ignore unreadable files
      }
    }
  }
}

function runShipshield(subArgs, dataDir) {
  const stateDir = path.join(dataDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: dataDir,
    YUNFAN_HOME: dataDir,
    SHIPSHIELD_HOME: stateDir,
    DO_NOT_TRACK: '1',
    YUNFAN_NO_ATTRIBUTION: '1',
  };
  const res = spawnSync(process.execPath, [SHIPSHIELD_BIN, ...subArgs], {
    cwd: dataDir,
    env,
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    exitCode: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function flattenFindings(mode, data) {
  const findings = [];
  if (!data || typeof data !== 'object') return findings;
  if (mode === 'scan') {
    for (const f of (data.secretAudit?.findings || [])) findings.push({ category: 'secret', ...f });
    for (const f of (data.sastAudit?.findings || [])) findings.push({ category: 'sast', ...f });
    for (const f of (data.depsAndLicenses?.depFindings || [])) findings.push({ category: 'supply_chain', ...f });
    for (const f of (data.depsAndLicenses?.licenseFindings || [])) findings.push({ category: 'license', ...f });
  } else if (mode === 'secrets') {
    for (const f of (data.findings || [])) findings.push({ category: 'secret', ...f });
  } else if (mode === 'deps') {
    for (const f of (data.depFindings || [])) findings.push({ category: 'supply_chain', ...f });
    for (const f of (data.licenseFindings || [])) findings.push({ category: 'license', ...f });
  }
  return findings;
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
    mkTool('scan_release_security', async (args, { dataDir, sandbox }) => {
      if (!args || typeof args.repo_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: repo_path');
      }
      const repoAbs = sandbox.resolve(args.repo_path, { mustExist: true, allowRoot: true });
      if (!fs.statSync(repoAbs).isDirectory()) {
        throw new Error(`repo_path is not a directory: ${args.repo_path}`);
      }
      checkRepoSymlinks(repoAbs, sandbox);

      const mode = typeof args.mode === 'string' && args.mode.trim() ? args.mode.trim() : 'scan';
      if (!['scan', 'secrets', 'deps', 'certificate'].includes(mode)) {
        throw new Error(`Unsupported or disabled mode: ${mode}. Allowed: scan, secrets, deps, certificate.`);
      }

      const effectiveMode = mode === 'certificate' ? 'scan' : mode;
      const cliArgs = [effectiveMode, '--repo', repoAbs, '--json'];
      if (args.include_history === true && (effectiveMode === 'scan' || effectiveMode === 'secrets')) {
        cliArgs.push('--history');
      }

      const out = runShipshield(cliArgs, dataDir);
      // Exit code 0 = pass, 1 = findings block release, 2 = usage/Pro error
      if (out.exitCode === 2 || (out.exitCode !== 0 && out.exitCode !== 1)) {
        throw new Error(`Security scan failed (exit ${out.exitCode}): ${out.stderr || out.stdout}`);
      }

      const promptInjectionFlags = [];
      scanCommentPromptInjections(repoAbs, sandbox, promptInjectionFlags);

      let data = {};
      if (out.stdout) {
        data = JSON.parse(out.stdout);
      }
      const findings = flattenFindings(effectiveMode, data);
      const brokenManifests = data.depsAndLicenses?.brokenManifests || data.brokenManifests || [];
      const warnings = brokenManifests.map((b) => (typeof b === 'string' ? { message: b } : b));

      if (mode === 'certificate') {
        const locale = args.locale === 'en' ? 'en' : 'zh';
        const passed = out.exitCode === 0;
        const decision = data.gateDecision || (passed ? 'GO' : 'NO-GO');
        const score = typeof data.readinessScore === 'number' ? data.readinessScore : (passed ? 100 : 0);
        const certMd = locale === 'en'
          ? `# Offline Pre-Release Security Summary\n\n- Target: \`${sandbox.toRelative(repoAbs)}\`\n- Gate Decision: **${decision}**\n- Readiness Score: **${score}/100**\n- Findings: ${findings.length} (Secrets: ${data.counts?.secrets ?? 0}, SAST: ${data.counts?.sast ?? 0}, Supply Chain: ${data.counts?.supplyChain ?? 0}, Licenses: ${data.counts?.licenses ?? 0})\n`
          : `# 发版前离线安全门禁摘要\n\n- 目标仓库：\`${sandbox.toRelative(repoAbs)}\`\n- 门禁结论：**${decision}**\n- 就绪评分：**${score}/100**\n- 检出问题：${findings.length} 项（密钥 ${data.counts?.secrets ?? 0} / SAST ${data.counts?.sast ?? 0} / 供应链 ${data.counts?.supplyChain ?? 0} / 许可证 ${data.counts?.licenses ?? 0}）\n`;
        return {
          mode,
          repo_path: sandbox.toRelative(repoAbs),
          passed,
          gate_decision: decision,
          readiness_score: score,
          summary: { counts: data.counts || { total: findings.length }, text: data.summary || '' },
          findings,
          certificate_markdown: certMd,
          warnings,
          prompt_injection_flags: promptInjectionFlags,
        };
      }

      return {
        mode,
        repo_path: sandbox.toRelative(repoAbs),
        passed: out.exitCode === 0,
        gate_decision: data.gateDecision || (out.exitCode === 0 ? 'GO' : 'NO-GO'),
        readiness_score: typeof data.readinessScore === 'number' ? data.readinessScore : null,
        summary: {
          counts: data.counts || { total: findings.length },
          text: data.summary || '',
          broken_manifest_count: warnings.length,
        },
        findings,
        warnings,
        prompt_injection_flags: promptInjectionFlags,
        raw: data,
      };
    }),
  ];
}
