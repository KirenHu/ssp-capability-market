#!/usr/bin/env node
/**
 * SSP Real Dual-Arch Offline Docker Verification Harness (`docker_dual_arch_test.mjs`)
 *
 * Usage:
 *   node harness/docker_dual_arch_test.mjs --pkg-dir <path> [--arches amd64,arm64]
 *
 * Runs static contract/license/leak checks AND executes the package read-only (:ro) inside BOTH
 * `ssp-linux-runner:amd64` (linux/amd64 -> x86_64) and `ssp-linux-runner:arm64` (linux/arm64 -> aarch64)
 * with `--network=none`. Writes verifiable receipts to `<pkg-dir>/test_results/linux_{amd64,arm64}.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FORBIDDEN_PATTERNS = [
  { name: 'dsh_word', re: /\bdsh\b/i },
  { name: 'dsh_prefix', re: /dsh[-_]/i },
  { name: 'cordis', re: /\bcordis\b/i },
  { name: 'workbuddy', re: /workbuddy/i },
  { name: 'sb_batch', re: /sb-batch-/i },
  { name: 'connector_zh', re: /连接器/ },
];

const FORBIDDEN_BINARY_EXTS = new Set(['.dylib', '.dll', '.exe', '.msi', '.dmg']);

const ARCH_TARGETS = {
  amd64: {
    platform: 'linux/amd64',
    image: 'ssp-linux-runner:amd64',
    expectedUnameM: 'x86_64',
    receiptFile: 'linux_amd64.json',
  },
  arm64: {
    platform: 'linux/arm64',
    image: 'ssp-linux-runner:arm64',
    expectedUnameM: 'aarch64',
    receiptFile: 'linux_arm64.json',
  },
};

function walkFiles(dir, skipDirs = new Set()) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (skipDirs.has(e.name)) continue;
      out.push(...walkFiles(full, skipDirs));
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function runStaticChecks(pkgDir) {
  const errors = [];
  const requiredFiles = [
    'manifest.json',
    'package.json',
    'README.md',
    'bin/cli.mjs',
    'bin/mcp.mjs',
    'tests/run_tests.mjs',
    'licenses/LICENSE',
    'licenses/THIRD_PARTY_NOTICES.txt',
    'licenses/recursive_deps_manifest.json',
  ];
  for (const rel of requiredFiles) {
    const p = path.join(pkgDir, rel);
    if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
      errors.push(`Missing or empty required package file: ${rel}`);
    }
  }
  if (errors.length > 0) return { passed: false, errors, audited_deps_count: 0 };

  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'manifest.json'), 'utf8'));
  const requiredManifestKeys = [
    'schema_version', 'service_id', 'service_name', 'version', 'pool', 'priority',
    'enterprise_domain', 'state_model', 'runtime', 'entrypoints', 'isolation',
    'capability', 'tools', 'licensing', 'verification',
  ];
  for (const k of requiredManifestKeys) {
    if (manifest[k] === undefined || manifest[k] === null) {
      errors.push(`manifest.json missing required field: ${k}`);
    }
  }
  if (!/^ssp-cap-[a-z0-9-]+$/.test(manifest.service_id || '')) {
    errors.push(`Invalid service_id format: ${manifest.service_id}`);
  }
  if (manifest.licensing?.compliance_status !== 'GREEN_PERMISSIVE' || manifest.licensing?.unverified_count !== 0) {
    errors.push('manifest.json licensing compliance_status must be GREEN_PERMISSIVE with unverified_count === 0');
  }

  // Recursive deps license audit
  const depsManifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'licenses/recursive_deps_manifest.json'), 'utf8'));
  if (!Array.isArray(depsManifest)) {
    errors.push('licenses/recursive_deps_manifest.json must be a JSON array');
  } else {
    for (const d of depsManifest) {
      if (d.status !== 'GREEN_PERMISSIVE') {
        errors.push(`Non-green dependency in recursive_deps_manifest.json: ${d.pkg}@${d.version} (${d.status})`);
      }
      if (!d.spdx || /待核|UNKNOWN|UNVERIFIED|GPL|AGPL|LGPL/i.test(d.spdx)) {
        errors.push(`Invalid or unverified SPDX in recursive_deps_manifest.json: ${d.pkg}@${d.version} (${d.spdx})`);
      }
      const absLic = path.join(pkgDir, d.license_rel_path || '');
      if (!d.license_rel_path || !fs.existsSync(absLic) || fs.statSync(absLic).size === 0) {
        errors.push(`Missing license file on disk for ${d.pkg}@${d.version}: ${d.license_rel_path}`);
      }
    }
  }

  // Leak scan on package files (excluding vendor/ third-party libs and verbatim upstream LICENSE texts)
  const scanTargets = [
    path.join(pkgDir, 'manifest.json'),
    path.join(pkgDir, 'package.json'),
    path.join(pkgDir, 'README.md'),
    path.join(pkgDir, 'licenses', 'THIRD_PARTY_NOTICES.txt'),
    path.join(pkgDir, 'licenses', 'recursive_deps_manifest.json'),
    ...walkFiles(path.join(pkgDir, 'bin')),
    ...walkFiles(path.join(pkgDir, 'src')),
    ...walkFiles(path.join(pkgDir, 'tests')),
  ];
  const leakHits = [];
  for (const file of scanTargets) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(pkgDir, file);
    for (const p of FORBIDDEN_PATTERNS) {
      const m = p.re.exec(content);
      if (m) {
        leakHits.push({ file: rel, rule: p.name, match: m[0] });
      }
    }
  }
  if (leakHits.length > 0) {
    errors.push(`Forbidden host/connector leaks detected: ${JSON.stringify(leakHits)}`);
  }

  // Forbidden non-Linux binaries scan in vendor/
  const vendorFiles = walkFiles(path.join(pkgDir, 'vendor'));
  for (const f of vendorFiles) {
    const ext = path.extname(f).toLowerCase();
    if (FORBIDDEN_BINARY_EXTS.has(ext)) {
      errors.push(`Forbidden non-Linux binary in vendor/: ${path.relative(pkgDir, f)}`);
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    audited_deps_count: Array.isArray(depsManifest) ? depsManifest.length : 0,
    leak_hits: leakHits,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[++i];
  }
  if (!args['pkg-dir']) {
    console.error('Usage: node docker_dual_arch_test.mjs --pkg-dir <path> [--arches amd64,arm64]');
    process.exit(2);
  }
  const pkgDir = path.resolve(args['pkg-dir']);
  const requestedArches = (args.arches || 'amd64,arm64').split(',').map((s) => s.trim()).filter(Boolean);

  const staticResult = runStaticChecks(pkgDir);
  if (!staticResult.passed) {
    console.error('[docker_dual_arch_test] STATIC GATE FAILED:\n' + staticResult.errors.join('\n'));
    process.exit(1);
  }

  const resultsDir = path.join(pkgDir, 'test_results');
  fs.mkdirSync(resultsDir, { recursive: true });

  const summary = {
    pkg_dir: pkgDir,
    static_checks: staticResult,
    arches: {},
    overall_status: 'PASS',
  };

  for (const arch of requestedArches) {
    const cfg = ARCH_TARGETS[arch];
    if (!cfg) throw new Error(`Unsupported arch: ${arch}`);

    const start = Date.now();
    const dockerArgs = [
      'run',
      '--rm',
      '--network=none',
      '--platform', cfg.platform,
      '-v', `${pkgDir}:/pkg:ro`,
      '-v', `${__dirname}:/harness:ro`,
      cfg.image,
      'node', '/harness/_container_probe.mjs',
      '--pkg', '/pkg',
      '--expected-arch', cfg.expectedUnameM,
    ];

    const res = spawnSync('docker', dockerArgs, {
      encoding: 'utf8',
      timeout: 300000,
      maxBuffer: 20 * 1024 * 1024,
    });

    let probeOutput = null;
    try {
      probeOutput = JSON.parse((res.stdout || '').trim());
    } catch {
      probeOutput = null;
    }

    const receipt = {
      ...(probeOutput || {}),
      docker_image: cfg.image,
      platform: cfg.platform,
      expected_uname_m: cfg.expectedUnameM,
      docker_exit_code: res.status ?? -1,
      total_duration_ms: Date.now() - start,
      static_checks: staticResult,
      overall_status: (res.status === 0 && probeOutput?.overall_status === 'PASS') ? 'PASS' : 'FAIL',
      raw_stderr: (res.stderr || '').trim() || undefined,
      raw_stdout_on_parse_error: probeOutput ? undefined : (res.stdout || '').slice(0, 2000),
    };

    const receiptPath = path.join(resultsDir, cfg.receiptFile);
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

    summary.arches[arch] = {
      overall_status: receipt.overall_status,
      uname_m: receipt.uname_m || null,
      node_version: receipt.node_version || null,
      python_version: receipt.python_version || null,
      duration_ms: receipt.total_duration_ms,
      receipt_path: receiptPath,
      suite_summary: receipt.checks?.package_test_suite?.report
        ? {
            passed: receipt.checks.package_test_suite.report.passed,
            failed: receipt.checks.package_test_suite.report.failed,
            dirty_data_cases: receipt.checks.package_test_suite.report.dirty_data_cases,
          }
        : null,
    };

    if (receipt.overall_status !== 'PASS') {
      summary.overall_status = 'FAIL';
    }
  }

  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.overall_status === 'PASS' ? 0 : 1);
}

main();
