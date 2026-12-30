#!/usr/bin/env node
/**
 * Stage 2 (0 LLM tokens): Static Hard Filter & Recursive License Audit.
 * Reads `<out>/delta_manifest.json`, NEVER touches `unchanged_skipped`, and filters:
 *   - Dead / 404 / unpublished / empty tarball
 *   - Official / DSH host-coupled / UI / theme / skin / plugin-market / platform-base
 *   - Non-Linux / macOS-only / Windows-only / desktop-Office / WPS / GUI dependencies
 *   - Prompt-only / markdown-only packages (0 executable LOC)
 *   - Strict recursive commercial license audit via `pipeline/audit-tools/audit_package.mjs`
 *
 * Writes:
 *   - `<out>/hard_filter_results.json` (100% conserved per-item verdicts)
 *   - `<out>/shortlist_for_llm.json`   (token-minimal surviving candidates + whitelist bumps)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyNpmLicense } from './audit-tools/lib/license.mjs';
import { KNOWN_PACKAGE_TRAPS, KNOWN_SYSTEM_BINARIES } from './audit-tools/lib/constants.mjs';
import { DependencyAuditEngine } from './audit-tools/lib/resolvers.mjs';
import { auditSingleTarget } from './audit-tools/audit_package.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`Usage:
  node pipeline/02_static_hard_filter.mjs [options]

Options:
  --manifest <path>       Path to delta_manifest.json from Stage 1 (required)
  --out <dir>             Output directory (default: directory containing --manifest)
  --fixture-mode          Evaluate fixture metadata offline without network downloads
  --concurrency <N>       Parallel audit workers in live mode (default: 4)
  --cache-dir <dir>       Disk cache directory for audit-tools (default: <repo>/.monthly-run/audit-cache)
  --no-verify-dep-licenses Disable per-dependency tarball LICENSE extraction in live mode
  -h, --help              Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    manifest: null,
    out: null,
    fixtureMode: false,
    concurrency: 4,
    cacheDir: path.join(REPO_ROOT, '.monthly-run', 'audit-cache'),
    verifyDepLicenses: true,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--manifest') opts.manifest = path.resolve(argv[++i]);
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--fixture-mode') opts.fixtureMode = true;
    else if (a === '--concurrency') opts.concurrency = Math.max(1, parseInt(argv[++i], 10) || 4);
    else if (a === '--cache-dir') opts.cacheDir = path.resolve(argv[++i]);
    else if (a === '--no-verify-dep-licenses') opts.verifyDepLicenses = false;
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  if (!opts.help) {
    if (!opts.manifest) throw new Error('Missing required --manifest <path>');
    if (!opts.out) opts.out = path.dirname(opts.manifest);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Fast 0-Token Metadata Rules (aligned with Phase-1 hard redlines)
// ---------------------------------------------------------------------------
const NON_LINUX_DEP_PATTERNS = [
  /^pyobjc/i,
  /^pywin32$/i,
  /^win32com$/i,
  /^comtypes$/i,
  /^xlwings$/i,
  /^docx2pdf$/i,
  /^appscript$/i,
  /^run-applescript$/i,
  /^applescript$/i,
  /^osascript$/i,
  /^node-mac-/i,
  /^mac-windows$/i,
  /^active-win$/i,
  /^electron$/i,
  /^pyautogui$/i,
  /^robotjs$/i,
  /^@nut-tree\/nut-js$/i,
  /^xdotool$/i,
  /^wps-?/i,
  /^libreoffice/i,
  /^soffice$/i,
  /-darwin(?:-|$)/i,
  /-win32(?:-|$)/i
];

const NON_LINUX_BINARIES = new Set([
  'osascript',
  'powershell',
  'pwsh',
  'soffice',
  'libreoffice',
  'unoconv',
  'wps',
  'et',
  'wpp',
  'xdotool',
  'pbcopy',
  'pbpaste',
  'open'
]);

const ENTERPRISE_VETO_RE =
  /\b(?:invoice|einvoice|ofd|pdf|docx|xlsx|pptx|excel|word|ocr|payroll|tax|audit|finance|accounting|contract|legal|sql|database|postgres|mysql|clickhouse|influxdb|etl|parquet|sast|sbom|dlp|crypto|cve|erp|sap|kingdee|odoo|jira|gitlab|github|gitea|jenkins|k8s|kubernetes|prometheus|loki|mqtt|pcb|gerber|cad|mermaid|graphviz|barcode|qrcode|imap|smtp|webdav|pubmed|biomedical)\b|发票|报销|对账|财税|算薪|社保|法务|合同|审计|数据库|脱敏|金蝶|禅道/i;

const HOST_UI_THEME_MARKET_RE =
  /\b(?:dsh[-_ ]?(?:theme|skin|wallpaper|pet|sidebar|topbar|titlebar|market|catalog|updater|installer|launcher|dock|avatar)|plugin[-_ ]?market|desktop[-_ ]?pet|cordis[-_ ]?plugin[-_ ]?ui)\b|桌宠|壁纸|皮肤|主题美化|侧栏挂件|插件市场/i;

const PLATFORM_BASE_RE =
  /\b(?:dsh[-_ ]?(?:session|memory|compaction|model[-_ ]?router|quota|token[-_ ]?meter|subagent|agent[-_ ]?loop|preset)|deepseek[-_ ]?harness[-_ ]?(?:core|runtime|memory|router)|cordis[-_ ]?framework)\b|模型路由|会话记忆|上下文压缩|额度统计/i;

const MACOS_WINDOWS_DESC_RE =
  /\b(?:macos[-_ ]?only|darwin[-_ ]?only|windows[-_ ]?only|applescript|osascript|win32\s*com|wps\s*office|microsoft\s*office\s*com|electron\s*desktop)\b|仅支持\s*(?:macOS|Windows)|依赖本地\s*(?:WPS|Office)/i;

function extractDepNames(rawDeps) {
  if (!rawDeps) return [];
  if (Array.isArray(rawDeps)) return rawDeps.map((x) => String(x).trim()).filter(Boolean);
  if (typeof rawDeps === 'object') return Object.keys(rawDeps);
  return [];
}

function isHostDep(depName) {
  const lower = String(depName || '').toLowerCase();
  return (
    lower.startsWith('@deepseek-ai/') ||
    lower === 'cordis' ||
    lower.startsWith('@cordisjs/') ||
    lower === 'cosmokit'
  );
}

function isExplicitCopyleftOrProprietary(spdx) {
  const s = String(spdx || '').toUpperCase();
  return (
    s.includes('AGPL') ||
    s.includes('GPL') ||
    s.includes('SSPL') ||
    s.includes('BUSL') ||
    s.includes('CC-BY-NC') ||
    s.includes('CC-BY-SA') ||
    s.includes('UNLICENSED') ||
    s.includes('PROPRIETARY') ||
    s.includes('COMMERCIAL')
  );
}

/**
 * Evaluate fast 0-token metadata gates before invoking full tarball/git audit.
 * Returns null if the item passes metadata gates, or a rejection object if blocked.
 */
export function evaluateMetadataGates(item, fixtureMode) {
  const textBlob = `${item.id || ''} ${item.name || ''} ${item.description || ''} ${(item.keywords || []).join(' ')}`;
  const runtimeDeps = extractDepNames(item.dependencies);
  const peerDeps = extractDepNames(item.peerDependencies);
  const allDeps = [...runtimeDeps, ...peerDeps];
  const hasBin =
    (Array.isArray(item.bin) && item.bin.length > 0) ||
    (item.bin && typeof item.bin === 'object' && Object.keys(item.bin).length > 0) ||
    (typeof item.bin === 'string' && item.bin.trim().length > 0);

  // 1. Dead / 404 / unpublished / empty tarball / install_failed
  if (
    ['404', 'unpublished', 'dead', 'unreachable'].includes(String(item.status || '').toLowerCase()) ||
    item.tarball_empty === true ||
    item.host_test_status === 'install_failed' ||
    item.host_test_status === 'boot_failed' ||
    (typeof item.unpacked_size === 'number' && item.unpacked_size < 256 && item.file_count === 0)
  ) {
    return {
      redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
      recheck_eligible: !item.deprecated,
      reason: `Dead, unreachable, empty tarball, or failed install (status=${item.status}, host_test_status=${item.host_test_status || 'none'})`
    };
  }

  // 2. Official packages / platform-base
  if (
    item.source_type === 'official' ||
    String(item.id || '').startsWith('@deepseek-ai/') ||
    item.platform_base === true
  ) {
    return {
      redline_code: 'R3_PLATFORM_BASE_OR_LLM_NATIVE',
      recheck_eligible: false,
      reason: 'Official DSH runtime/monorepo package or platform-base infrastructure'
    };
  }

  // 3. Strict license metadata gate (reuses audit-tools/lib/license.mjs)
  if (item.license !== null && item.license !== undefined && String(item.license).trim() !== '') {
    const licResult = classifyNpmLicense({ license: item.license });
    if (licResult.category !== 'GREEN_PERMISSIVE') {
      const permanent = isExplicitCopyleftOrProprietary(licResult.effectiveSpdx);
      return {
        redline_code: 'R1_LICENSE',
        recheck_eligible: !permanent,
        reason: `Non-permissive license "${item.license}" -> ${licResult.effectiveSpdx} (${licResult.category}): ${licResult.reason}`
      };
    }
  } else if (fixtureMode && !item.local_dir && !item.local_tgz) {
    return {
      redline_code: 'R1_LICENSE',
      recheck_eligible: true,
      reason: 'Missing or undeclared SPDX license metadata'
    };
  }

  // 3b. Dependency license traps (known copyleft/non-commercial deps or fixture dep license map)
  for (const dep of allDeps) {
    const trap = KNOWN_PACKAGE_TRAPS[dep.toLowerCase()];
    if (trap && trap.category && trap.category !== 'GREEN_PERMISSIVE') {
      return {
        redline_code: 'R1_LICENSE',
        recheck_eligible: true,
        reason: `Dependency "${dep}" triggers known license trap (${trap.spdx || trap.category})`
      };
    }
  }
  if (item.dependencies_licenses && typeof item.dependencies_licenses === 'object') {
    for (const [depName, depLic] of Object.entries(item.dependencies_licenses)) {
      const res = classifyNpmLicense({ license: depLic });
      if (res.category !== 'GREEN_PERMISSIVE') {
        return {
          redline_code: 'R1_LICENSE',
          recheck_eligible: true,
          reason: `Dependency "${depName}" has non-permissive license "${depLic}" (${res.effectiveSpdx})`
        };
      }
    }
  }

  // 4. Non-Linux / macOS-only / Windows-only / Desktop-Office / WPS / GUI
  if (Array.isArray(item.os) && item.os.length > 0) {
    const normOs = item.os.map((s) => String(s).trim().toLowerCase());
    const explicitBlockLinux = normOs.includes('!linux');
    const positiveOs = normOs.filter((s) => !s.startsWith('!'));
    if (explicitBlockLinux || (positiveOs.length > 0 && !positiveOs.includes('linux'))) {
      return {
        redline_code: 'R4_NOT_LINUX_HEADLESS',
        recheck_eligible: false,
        reason: `Package OS constraint excludes Linux: os=${JSON.stringify(item.os)}`
      };
    }
  }

  for (const dep of allDeps) {
    if (NON_LINUX_DEP_PATTERNS.some((re) => re.test(dep))) {
      return {
        redline_code: 'R4_NOT_LINUX_HEADLESS',
        recheck_eligible: false,
        reason: `Non-Linux / desktop GUI / local Office dependency detected: "${dep}"`
      };
    }
  }

  for (const binName of item.system_binaries || []) {
    const low = String(binName).trim().toLowerCase();
    if (NON_LINUX_BINARIES.has(low)) {
      return {
        redline_code: 'R4_NOT_LINUX_HEADLESS',
        recheck_eligible: false,
        reason: `Non-headless-Linux or local desktop Office binary invoked: "${binName}"`
      };
    }
    const sysInfo = KNOWN_SYSTEM_BINARIES[low];
    if (sysInfo) {
      if (sysInfo.linuxHeadless === false) {
        return {
          redline_code: 'R4_NOT_LINUX_HEADLESS',
          recheck_eligible: false,
          reason: `System binary "${binName}" is not headless-Linux compatible`
        };
      }
      if (sysInfo.category && sysInfo.category !== 'GREEN_PERMISSIVE') {
        return {
          redline_code: 'R1_LICENSE',
          recheck_eligible: true,
          reason: `System binary "${binName}" has non-permissive license (${sysInfo.spdx || sysInfo.category})`
        };
      }
    }
  }

  if (MACOS_WINDOWS_DESC_RE.test(textBlob)) {
    return {
      redline_code: 'R4_NOT_LINUX_HEADLESS',
      recheck_eligible: false,
      reason: 'Package targets macOS/Windows-only, AppleScript, Electron desktop GUI, or local WPS/MS Office'
    };
  }

  // 5. DSH host coupling / UI / theme / market / platform-base signatures
  if (item.host_coupled === true || item.dsh_client_ui === true) {
    return {
      redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
      recheck_eligible: false,
      reason: 'DSH/Cordis host-coupled runtime plugin or web-client UI slot (no standalone business loop)'
    };
  }

  const hostRuntimeDeps = runtimeDeps.filter(isHostDep);
  if (hostRuntimeDeps.length > 0 && !hasBin) {
    return {
      redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
      recheck_eligible: false,
      reason: `Direct DSH/Cordis host runtime dependencies (${hostRuntimeDeps.join(', ')}) without standalone CLI entrypoint`
    };
  }

  if (!ENTERPRISE_VETO_RE.test(textBlob)) {
    if (HOST_UI_THEME_MARKET_RE.test(textBlob)) {
      return {
        redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
        recheck_eligible: false,
        reason: 'DSH host UI/theme/skin/pet/plugin-market extension without standalone enterprise capability'
      };
    }
    if (PLATFORM_BASE_RE.test(textBlob)) {
      return {
        redline_code: 'R3_PLATFORM_BASE_OR_LLM_NATIVE',
        recheck_eligible: false,
        reason: 'Platform-base agent runtime capability (session/memory/model-router/quota)'
      };
    }
  }

  // 6. Prompt-only / markdown-only packages
  if (item.prompt_only === true || (item.executable_code_loc === 0 && !item.local_dir && !item.local_tgz)) {
    return {
      redline_code: 'R3_LLM_NATIVE_85PLUS',
      recheck_eligible: false,
      reason: 'Prompt-only / Markdown-only skill package with 0 executable business logic'
    };
  }

  return null;
}

function mapAuditReportToRejection(report) {
  if (report.auditStatus !== 'COMPLETED' || !report.verdict) {
    return {
      redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
      recheck_eligible: true,
      reason: `Audit failed or package unreachable: ${report.error || 'unknown error'}`
    };
  }

  const v = report.verdict;
  if (v.overallPass) return null;

  const failed = new Set(v.failedRedlines || []);
  if (failed.has('R1_LICENSE') || v.redline1_license?.status !== 'PASS_PERMISSIVE') {
    const blockers = (v.redline1_license?.blockers || []).map((b) => `${b.item}:${b.reason || b.spdx}`).slice(0, 3);
    const ownCat = v.redline1_license?.ownLicense?.category;
    const ownSpdx = v.redline1_license?.ownLicense?.effectiveSpdx;
    const ownHardCopyleft = ownCat === 'RED_BLOCKED' && isExplicitCopyleftOrProprietary(ownSpdx);
    return {
      redline_code: 'R1_LICENSE',
      recheck_eligible: !ownHardCopyleft,
      reason: `Recursive license audit failed (${v.redline1_license?.status}): ${blockers.join('; ') || 'missing/non-permissive license'}`
    };
  }

  if (failed.has('R4_NOT_LINUX_HEADLESS')) {
    const blockers = (v.redline4_linux_headless?.blockers || []).slice(0, 3).join('; ');
    return {
      redline_code: 'R4_NOT_LINUX_HEADLESS',
      recheck_eligible: false,
      reason: `Headless Linux dual-arch check failed: ${blockers || 'non-Linux/GUI/desktop Office dependency'}`
    };
  }

  if (failed.has('R2_HOST_COUPLED')) {
    return {
      redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
      recheck_eligible: false,
      reason: `Host coupling check failed (${v.redline2_standalone?.couplingClassification || 'DEEP_HOST_COUPLED'})`
    };
  }

  if (failed.has('R3_LLM_NATIVE_85PLUS') || failed.has('R3_NO_STANDALONE_CODE_SUBSTANCE')) {
    return {
      redline_code: 'R3_LLM_NATIVE_85PLUS',
      recheck_eligible: false,
      reason: `Executable substance / 85-pt LLM gate failed (${v.redline3_substance?.classification || 'PROMPT_ONLY'})`
    };
  }

  return {
    redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
    recheck_eligible: false,
    reason: `Failed redlines: ${Array.from(failed).join(', ') || 'unspecified'}`
  };
}

function buildAuditTarget(item) {
  if (item.local_dir) return { id: item.id, dir: item.local_dir };
  if (item.local_tgz) return { id: item.id, tgz: item.local_tgz };
  if (item.tarball_url && /^https?:\/\//i.test(item.tarball_url)) {
    return { id: item.id, tgz: item.tarball_url };
  }
  if (item.npm_package) {
    return {
      id: item.id,
      npm: item.version ? `${item.npm_package}@${item.version}` : item.npm_package
    };
  }
  if (item.github_repo) {
    const [repo, sub] = item.github_repo.split('#');
    return {
      id: item.id,
      git: sub ? `https://github.com/${repo}.git@${sub}` : `https://github.com/${repo}.git`
    };
  }
  return null;
}

function toTokenMinimalShortlistItem(item, auditReport) {
  const rec = {
    id: item.id,
    bucket: item.bucket,
    source_type: item.source_type || 'community',
    name: item.name || item.id,
    version: item.version || '',
    license:
      auditReport?.verdict?.redline1_license?.ownLicense?.effectiveSpdx ||
      item.license ||
      'VERIFIED_PERMISSIVE',
    description: String(item.description || '').slice(0, 280),
    install_target: item.install_target || item.npm_package || item.github_repo || item.id
  };
  if (item.baseline_version) rec.baseline_version = item.baseline_version;
  if (item.target_service_id) rec.target_service_id = item.target_service_id;
  if (item.previous_redline_code) rec.previous_redline_code = item.previous_redline_code;

  if (auditReport?.verdict) {
    rec.static_audit = {
      pool_hint: auditReport.verdict.pool || null,
      state_model_hint: auditReport.verdict.state_model || null,
      executable_loc: auditReport.verdict.redline3_substance?.executableCodeLoc ?? null,
      npm_deps: auditReport.verdict.redline1_license?.totalNpmDepsAudited ?? 0,
      pypi_deps: auditReport.verdict.redline1_license?.totalPyPIDepsAudited ?? 0
    };
  } else {
    rec.static_audit = {
      executable_loc: item.executable_code_loc ?? null,
      bin: item.bin || null,
      deps_count: extractDepNames(item.dependencies).length
    };
  }
  return rec;
}

export async function runStaticHardFilter(opts) {
  if (!fs.existsSync(opts.manifest)) {
    throw new Error(`Delta manifest not found: ${opts.manifest}`);
  }
  const delta = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'));
  const fixtureMode = opts.fixtureMode || delta.mode === 'fixture';

  // STRICT INVARIANT: NEVER process unchanged_skipped!
  const queue = [
    ...(delta.brand_new || []).map((x) => ({ ...x, bucket: 'brand_new' })),
    ...(delta.former_elim_recheck || []).map((x) => ({ ...x, bucket: 'former_elim_recheck' })),
    ...(delta.whitelist_version_bumps || []).map((x) => ({ ...x, bucket: 'whitelist_version_bumps' }))
  ];

  let engine = null;
  async function getEngine() {
    if (!engine) {
      engine = new DependencyAuditEngine({
        cacheDir: opts.cacheDir,
        verifyDepLicenses: !fixtureMode && opts.verifyDepLicenses,
        maxDepth: 25,
        offline: fixtureMode
      });
      await engine.initCacheDirs();
    }
    return engine;
  }

  const results = new Array(queue.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= queue.length) break;
      const item = queue[idx];

      // Gate A: Fast 0-token metadata filters
      const metaReject = evaluateMetadataGates(item, fixtureMode);
      if (metaReject) {
        const isBump = item.bucket === 'whitelist_version_bumps';
        results[idx] = {
          id: item.id,
          bucket: item.bucket,
          source_type: item.source_type || 'community',
          version: item.version || '',
          baseline_version: item.baseline_version || null,
          target_service_id: item.target_service_id || null,
          status: isBump ? 'BUMP_REGRESSION_BLOCKED' : 'FILTERED_0_TOKEN',
          disposition_if_persisted: isBump ? 'KEEP_PINNED_RETAINED' : 'ELIMINATED',
          redline_code: metaReject.redline_code,
          recheck_eligible: metaReject.recheck_eligible,
          reason: metaReject.reason,
          deep_audit_ran: false
        };
        continue;
      }

      // Gate B: Deep recursive audit via audit_package.mjs (live mode, or local_dir/local_tgz in fixture mode)
      const shouldRunDeepAudit = !fixtureMode || Boolean(item.local_dir || item.local_tgz);
      let auditReport = null;

      if (shouldRunDeepAudit) {
        const target = buildAuditTarget(item);
        if (!target) {
          const isBump = item.bucket === 'whitelist_version_bumps';
          results[idx] = {
            id: item.id,
            bucket: item.bucket,
            source_type: item.source_type || 'community',
            version: item.version || '',
            baseline_version: item.baseline_version || null,
            target_service_id: item.target_service_id || null,
            status: isBump ? 'BUMP_REGRESSION_BLOCKED' : 'FILTERED_0_TOKEN',
            disposition_if_persisted: isBump ? 'KEEP_PINNED_RETAINED' : 'ELIMINATED',
            redline_code: 'R2_HOST_COUPLED_OR_INCOMPLETE',
            recheck_eligible: true,
            reason: 'No auditable npm/tarball/git/local install target available',
            deep_audit_ran: false
          };
          continue;
        }
        const eng = await getEngine();
        auditReport = await auditSingleTarget(target, eng);
        const deepReject = mapAuditReportToRejection(auditReport);
        if (deepReject) {
          const isBump = item.bucket === 'whitelist_version_bumps';
          results[idx] = {
            id: item.id,
            bucket: item.bucket,
            source_type: item.source_type || 'community',
            version: item.version || '',
            baseline_version: item.baseline_version || null,
            target_service_id: item.target_service_id || null,
            status: isBump ? 'BUMP_REGRESSION_BLOCKED' : 'FILTERED_0_TOKEN',
            disposition_if_persisted: isBump ? 'KEEP_PINNED_RETAINED' : 'ELIMINATED',
            redline_code: deepReject.redline_code,
            recheck_eligible: deepReject.recheck_eligible,
            reason: deepReject.reason,
            deep_audit_ran: true
          };
          continue;
        }
      }

      // Survived all 0-token hard filters -> route to Stage 3 shortlist!
      results[idx] = {
        id: item.id,
        bucket: item.bucket,
        source_type: item.source_type || 'community',
        version: item.version || '',
        baseline_version: item.baseline_version || null,
        target_service_id: item.target_service_id || null,
        status: 'PASS_TO_LLM',
        redline_code: 'NONE',
        recheck_eligible: true,
        reason: 'Passed all 0-token static hard filters and license checks',
        deep_audit_ran: shouldRunDeepAudit,
        shortlist_entry: toTokenMinimalShortlistItem(item, auditReport)
      };
    }
  }

  const workerCount = Math.min(opts.concurrency, Math.max(1, queue.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const shortlistItems = [];
  const whitelistRegressionAlerts = [];
  const filteredByRedline = {};
  let passedCount = 0;
  let filteredCount = 0;
  let shortlistNewAndRecheck = 0;
  let shortlistWhitelistBumps = 0;

  const cleanResults = results.map((r) => {
    const { shortlist_entry: slEntry, ...rest } = r;
    if (r.status === 'PASS_TO_LLM') {
      passedCount++;
      shortlistItems.push(slEntry);
      if (r.bucket === 'whitelist_version_bumps') shortlistWhitelistBumps++;
      else shortlistNewAndRecheck++;
    } else {
      filteredCount++;
      filteredByRedline[r.redline_code] = (filteredByRedline[r.redline_code] || 0) + 1;
      if (r.status === 'BUMP_REGRESSION_BLOCKED') {
        whitelistRegressionAlerts.push({
          id: r.id,
          target_service_id: r.target_service_id,
          baseline_version: r.baseline_version,
          version: r.version,
          redline_code: r.redline_code,
          reason: r.reason
        });
      }
    }
    return rest;
  });

  const conservationVerified = passedCount + filteredCount === queue.length;
  if (!conservationVerified) {
    throw new Error(`Hard filter conservation broken: ${passedCount} + ${filteredCount} !== ${queue.length}`);
  }

  const nowIso = new Date().toISOString();
  const hardFilterDoc = {
    schema_version: '1.0.0',
    generated_at: nowIso,
    mode: fixtureMode ? 'fixture' : 'live',
    unchanged_skipped_not_processed: delta.summary?.unchanged_skipped_count ?? 0,
    summary: {
      total_evaluated: queue.length,
      passed_count: passedCount,
      filtered_count: filteredCount,
      shortlist_new_and_recheck_count: shortlistNewAndRecheck,
      shortlist_whitelist_bumps_count: shortlistWhitelistBumps,
      whitelist_bumps_regression_blocked_count: whitelistRegressionAlerts.length,
      whitelist_bumps_actionable_count: shortlistWhitelistBumps + whitelistRegressionAlerts.length,
      filtered_by_redline: filteredByRedline,
      conservation_verified: conservationVerified
    },
    results: cleanResults
  };

  const shortlistDoc = {
    schema_version: '1.0.0',
    generated_at: nowIso,
    mode: fixtureMode ? 'fixture' : 'live',
    summary: {
      total_shortlist: shortlistItems.length,
      new_and_recheck_count: shortlistNewAndRecheck,
      whitelist_bumps_count: shortlistWhitelistBumps,
      whitelist_regression_alerts_count: whitelistRegressionAlerts.length
    },
    items: shortlistItems,
    whitelist_regression_alerts: whitelistRegressionAlerts
  };

  fs.mkdirSync(opts.out, { recursive: true });
  const resultsPath = path.join(opts.out, 'hard_filter_results.json');
  const shortlistPath = path.join(opts.out, 'shortlist_for_llm.json');
  fs.writeFileSync(resultsPath, JSON.stringify(hardFilterDoc, null, 2) + '\n', 'utf8');
  fs.writeFileSync(shortlistPath, JSON.stringify(shortlistDoc, null, 2) + '\n', 'utf8');

  return { resultsPath, shortlistPath, hardFilterDoc, shortlistDoc };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const cliOpts = parseArgs(process.argv.slice(2));
  if (cliOpts.help) {
    printHelp();
    process.exit(0);
  }
  runStaticHardFilter(cliOpts)
    .then(({ resultsPath, shortlistPath, hardFilterDoc }) => {
      console.log(
        JSON.stringify({
          stage: '02_static_hard_filter',
          results_path: path.relative(REPO_ROOT, resultsPath) || resultsPath,
          shortlist_path: path.relative(REPO_ROOT, shortlistPath) || shortlistPath,
          summary: hardFilterDoc.summary
        })
      );
    })
    .catch((err) => {
      console.error(`[02_static_hard_filter] ERROR: ${err.message}`);
      process.exit(2);
    });
}
