/**
 * SSP Service Adapter for ssp-cap-spdx-license-sbom-auditor
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { collectAllDependencies } from './core/collectors.mjs';
import { detectLicenseConflicts, evaluateSpdxAgainstPolicy } from './core/spdx.mjs';
import { buildSpdx23Json, buildThirdPartyNotices } from './core/sbom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertRepoNoSymlinkEscape(dir, sandbox, depth = 0) {
  if (depth > 4) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === '.git') continue;
    const full = path.join(dir, e.name);
    sandbox.assertNoSymlinkEscape(full);
    if (e.isDirectory() && (e.name === 'node_modules' || e.name === '.venv' || e.name === 'venv' || e.name.startsWith('@'))) {
      assertRepoNoSymlinkEscape(full, sandbox, depth + 1);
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
    mkTool('audit_repo_licenses_sbom', async (args, { sandbox }) => {
      if (!args || typeof args.repo_dir !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: repo_dir');
      }
      const repoAbs = sandbox.resolve(args.repo_dir, { mustExist: true, allowRoot: true });
      const st = fs.statSync(repoAbs);
      if (!st.isDirectory()) {
        throw new Error(`repo_dir is not a directory: ${args.repo_dir}`);
      }
      assertRepoNoSymlinkEscape(repoAbs, sandbox);

      const policy = typeof args.policy === 'string' && args.policy.trim()
        ? args.policy.trim()
        : 'commercial-permissive';
      const includeDev = args.include_dev !== false;

      // Validate optional output paths strictly inside tenant sandbox before work
      let outSbomAbs = null;
      let outNoticesAbs = null;
      if (args.write_sbom_rel_path !== undefined && args.write_sbom_rel_path !== null && args.write_sbom_rel_path !== '') {
        if (typeof args.write_sbom_rel_path !== 'string') throw new Error('write_sbom_rel_path must be a string');
        outSbomAbs = sandbox.resolve(args.write_sbom_rel_path, { mustExist: false, allowRoot: false });
      }
      if (args.write_notices_rel_path !== undefined && args.write_notices_rel_path !== null && args.write_notices_rel_path !== '') {
        if (typeof args.write_notices_rel_path !== 'string') throw new Error('write_notices_rel_path must be a string');
        outNoticesAbs = sandbox.resolve(args.write_notices_rel_path, { mustExist: false, allowRoot: false });
      }

      const collected = collectAllDependencies(repoAbs);
      const filteredPkgs = includeDev
        ? collected.packages
        : collected.packages.filter((p) => p.scope !== 'dev');

      const promptInjectionFlags = [];
      const evaluated = filteredPkgs.map((pkg) => {
        const evalRes = evaluateSpdxAgainstPolicy(pkg.licenseDeclared, policy);
        for (const field of ['name', 'copyright', 'licenseDeclared']) {
          if (pkg[field]) {
            const checked = sandbox.sanitizeUntrustedText(pkg[field], { field: `${pkg.name}.${field}` });
            if (checked.flagged) promptInjectionFlags.push(...checked.flags);
          }
        }
        return { ...pkg, evaluation: evalRes };
      });

      const blocked = evaluated.filter((p) => !p.evaluation.allowed && p.evaluation.tier !== 'unknown');
      const review = evaluated.filter((p) => !p.evaluation.allowed && p.evaluation.tier === 'unknown');
      const conflicts = detectLicenseConflicts(evaluated);
      const violationsCount = blocked.length + review.length;
      const compliant = violationsCount === 0 && conflicts.length === 0;

      const auditResult = {
        rootName: collected.rootName,
        rootVersion: collected.rootVersion,
        rootLicense: collected.rootLicense,
        policy,
        timestamp: new Date().toISOString(),
        totalPackages: evaluated.length,
        violationsCount,
        packages: evaluated,
        conflicts,
      };

      const sbom = buildSpdx23Json(auditResult);
      const noticesMd = buildThirdPartyNotices(auditResult);
      const writtenFiles = [];

      if (outSbomAbs) {
        fs.mkdirSync(path.dirname(outSbomAbs), { recursive: true });
        fs.writeFileSync(outSbomAbs, JSON.stringify(sbom, null, 2) + '\n', 'utf8');
        writtenFiles.push({ kind: 'sbom', path: sandbox.toRelative(outSbomAbs) });
      }
      if (outNoticesAbs) {
        fs.mkdirSync(path.dirname(outNoticesAbs), { recursive: true });
        fs.writeFileSync(outNoticesAbs, noticesMd, 'utf8');
        writtenFiles.push({ kind: 'notices', path: sandbox.toRelative(outNoticesAbs) });
      }

      return {
        compliant,
        policy,
        total_packages: evaluated.length,
        blocked: blocked.map((p) => ({
          ecosystem: p.ecosystem,
          name: p.name,
          version: p.version,
          license: p.licenseDeclared,
          tier: p.evaluation.tier,
          severity: p.evaluation.severity,
          reasons: p.evaluation.reasons,
        })),
        review: review.map((p) => ({
          ecosystem: p.ecosystem,
          name: p.name,
          version: p.version,
          license: p.licenseDeclared,
          tier: p.evaluation.tier,
          reasons: p.evaluation.reasons,
        })),
        conflicts,
        warnings: collected.warnings || [],
        prompt_injection_flags: promptInjectionFlags,
        sbom,
        notices_md: noticesMd,
        written_files: writtenFiles,
      };
    }),

    mkTool('evaluate_spdx_expression', async (args) => {
      if (!args || typeof args.expression !== 'string') {
        throw new Error('Missing required string parameter: expression');
      }
      const policy = typeof args.policy === 'string' && args.policy.trim()
        ? args.policy.trim()
        : 'commercial-permissive';
      const res = evaluateSpdxAgainstPolicy(args.expression, policy);
      return {
        expression: args.expression,
        policy,
        allowed: res.allowed,
        concluded: res.concluded,
        tier: res.tier,
        severity: res.severity,
        reasons: res.reasons,
      };
    }),
  ];
}
