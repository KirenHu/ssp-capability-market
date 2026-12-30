#!/usr/bin/env node
/**
 * SSP Enterprise Capability Market — Deep Recursive Package & Skill Auditor
 * Supports: --npm, --tgz, --git, --dir, --batch, --out, --verify-dep-licenses
 * Zero untrusted code execution: fetches registry packuments & archives over HTTPS and extracts passively.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { isForbiddenPath } from './lib/constants.mjs';
import { splitNpmSpec, resolveNpmVersionFromPackument } from './lib/semver.mjs';
import { DependencyAuditEngine } from './lib/resolvers.mjs';
import { scanPackageDirectory, synthesizeRedlineVerdict } from './lib/scanner.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CACHE_DIR = path.join(__dirname, '.cache');

function printHelp() {
  console.log(`Usage:
  node audit_package.mjs [target] [options]

Targets (choose one):
  --npm <name[@version]>       Audit an npm package from registry.npmjs.org
  --tgz <path_or_https_url>    Audit a local or remote .tgz / .tar.gz tarball
  --git <git_url[@subdir]>     Shallow-clone a git repo (supports @subdir or /tree/<branch>/<subdir>)
  --dir <local_extracted_dir>  Audit a local directory
  --batch <jsonl_or_json_in>   Concurrently audit a batch of targets

Options:
  --out <output.json|.jsonl>   Write structured report to file (defaults to stdout)
  --verify-dep-licenses        Inspect actual dependency tarballs/wheels for LICENSE/COPYING/NOTICE files
  --concurrency <N>            Concurrency for --batch mode (default: 8)
  --cache-dir <dir>            Disk cache directory (default: ./audit-tools/.cache)
  --max-depth <N>              Maximum transitive dependency recursion depth (default: 25)
  --offline                    Use local disk cache only
  -h, --help                   Show this help message
`);
}

function parseCliArgs(argv) {
  const opts = {
    npm: null,
    tgz: null,
    git: null,
    dir: null,
    batch: null,
    out: null,
    verifyDepLicenses: false,
    concurrency: 8,
    cacheDir: DEFAULT_CACHE_DIR,
    maxDepth: 25,
    offline: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--npm') opts.npm = argv[++i];
    else if (arg === '--tgz') opts.tgz = argv[++i];
    else if (arg === '--git') opts.git = argv[++i];
    else if (arg === '--dir') opts.dir = argv[++i];
    else if (arg === '--batch') opts.batch = argv[++i];
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--verify-dep-licenses') opts.verifyDepLicenses = true;
    else if (arg === '--concurrency') opts.concurrency = Math.max(1, parseInt(argv[++i], 10) || 8);
    else if (arg === '--cache-dir') opts.cacheDir = path.resolve(argv[++i]);
    else if (arg === '--max-depth') opts.maxDepth = Math.max(1, parseInt(argv[++i], 10) || 25);
    else if (arg === '--offline') opts.offline = true;
    else throw new Error(`Unknown CLI argument: ${arg}`);
  }
  return opts;
}

// Validate tar archive entries before extracting to prevent tar-slip path traversal
async function extractTarballSafely(tgzPath, extractDir) {
  const { stdout } = await execFileAsync('tar', ['-tzf', tgzPath], { maxBuffer: 32 * 1024 * 1024 });
  for (const entry of stdout.split(/\r?\n/)) {
    if (!entry) continue;
    const norm = entry.replace(/\\/g, '/');
    if (norm.startsWith('/') || norm.split('/').includes('..')) {
      throw new Error(`Refusing unsafe tarball path traversal entry: ${entry}`);
    }
  }
  await fs.mkdir(extractDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', tgzPath, '--no-same-owner', '-C', extractDir], {
    maxBuffer: 32 * 1024 * 1024
  });
}

// Parse flexible git target specs:
//   - https://github.com/org/repo.git@packages/foo
//   - https://github.com/org/repo#main@packages/foo
//   - https://github.com/org/repo/tree/main/skills/pdf
//   - github:org/repo@subdir
function parseGitSpec(rawGit) {
  let s = String(rawGit).trim().replace(/^git\+/, '');
  if (s.startsWith('github:')) {
    const rest = s.slice('github:'.length);
    const [repoPart, subdirPart] = rest.split('@');
    return {
      repoUrl: `https://github.com/${repoPart}.git`,
      branch: null,
      subdir: subdirPart || ''
    };
  }

  // GitHub web tree URL: https://github.com/<owner>/<repo>/tree/<branch>/<subdir...>
  const treeMatch = s.match(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)\/tree\/([^/]+)(?:\/(.+))?$/);
  if (treeMatch) {
    return {
      repoUrl: `${treeMatch[1]}.git`,
      branch: treeMatch[2],
      subdir: treeMatch[3] || ''
    };
  }

  // Check @subdir at end (avoiding git@github.com SSH prefix!)
  let subdir = '';
  const protoEnd = s.indexOf('://');
  const searchFrom = protoEnd !== -1 ? protoEnd + 3 : s.startsWith('git@') ? s.indexOf(':') + 1 : 0;
  const atIdx = s.indexOf('@', searchFrom);
  if (atIdx !== -1) {
    subdir = s.slice(atIdx + 1).replace(/^\/+/, '');
    s = s.slice(0, atIdx);
  }

  let branch = null;
  const hashIdx = s.indexOf('#');
  if (hashIdx !== -1) {
    const frag = s.slice(hashIdx + 1);
    s = s.slice(0, hashIdx);
    if (frag.includes(':') && !subdir) {
      const [b, sub] = frag.split(':');
      branch = b || null;
      subdir = sub || '';
    } else {
      branch = frag || null;
    }
  }

  return { repoUrl: s, branch, subdir };
}

async function prepareGitDirectory(gitSpecStr, cacheDir) {
  const { repoUrl, branch, subdir } = parseGitSpec(gitSpecStr);
  const hash = crypto
    .createHash('sha1')
    .update(`${repoUrl}#${branch || 'HEAD'}`)
    .digest('hex')
    .slice(0, 16);
  const repoCacheRoot = path.join(cacheDir, 'git-repos');
  await fs.mkdir(repoCacheRoot, { recursive: true });
  const cloneDir = path.join(repoCacheRoot, hash);

  if (!existsSync(path.join(cloneDir, '.git'))) {
    await fs.rm(cloneDir, { recursive: true, force: true });
    const args = ['clone', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push(repoUrl, cloneDir);
    await execFileAsync('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024
    });
  }

  const targetDir = subdir ? path.join(cloneDir, subdir) : cloneDir;
  if (!existsSync(targetDir)) {
    throw new Error(`Subdirectory "${subdir}" not found inside cloned repo ${repoUrl}`);
  }
  return { targetDir, repoUrl, branch, subdir };
}

/**
 * Audit a single target descriptor: { id?, npm?, tgz?, git?, dir? }
 */
export async function auditSingleTarget(targetDesc, engine) {
  const startedAt = Date.now();
  let tempExtractDir = null;

  try {
    let auditDir = null;
    let targetMeta = {
      id: targetDesc.id || null,
      mode: null,
      input: null,
      name: null,
      version: null,
      tarballUrl: null
    };

    if (targetDesc.npm) {
      targetMeta.mode = 'npm';
      targetMeta.input = targetDesc.npm;
      const { name, versionSpec } = splitNpmSpec(targetDesc.npm);
      const packument = await engine.getNpmPackument(name);
      if (!packument) {
        throw new Error(`NPM package "${name}" not found (404)`);
      }
      const resolvedVer = resolveNpmVersionFromPackument(packument, versionSpec);
      if (!resolvedVer || !packument.versions?.[resolvedVer]) {
        throw new Error(`Could not resolve version "${versionSpec}" for npm package "${name}"`);
      }
      const vMeta = packument.versions[resolvedVer];
      const tarballUrl = vMeta.dist?.tarball;
      if (!tarballUrl) {
        throw new Error(`No dist.tarball URL in packument for ${name}@${resolvedVer}`);
      }
      targetMeta.name = name;
      targetMeta.version = resolvedVer;
      targetMeta.tarballUrl = tarballUrl;

      const safeKey = `${name.replace(/\//g, '__')}-${resolvedVer}`;
      const tgzPath = path.join(engine.cacheDir, 'tarballs', 'npm', `${safeKey}.tgz`);
      await engine.downloadFileCached(tarballUrl, tgzPath);

      tempExtractDir = path.join(
        engine.cacheDir,
        'tmp',
        `npm-${safeKey}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      );
      await extractTarballSafely(tgzPath, tempExtractDir);
      auditDir = tempExtractDir;
    } else if (targetDesc.tgz) {
      targetMeta.mode = 'tgz';
      targetMeta.input = targetDesc.tgz;
      let localTgz = targetDesc.tgz;
      if (/^https?:\/\//i.test(targetDesc.tgz)) {
        const urlHash = crypto.createHash('sha1').update(targetDesc.tgz).digest('hex').slice(0, 14);
        localTgz = path.join(engine.cacheDir, 'tarballs', 'npm', `remote-${urlHash}.tgz`);
        await engine.downloadFileCached(targetDesc.tgz, localTgz);
        targetMeta.tarballUrl = targetDesc.tgz;
      } else {
        localTgz = path.resolve(targetDesc.tgz);
        if (isForbiddenPath(localTgz)) {
          throw new Error(`Refusing forbidden tarball path: ${localTgz}`);
        }
      }
      tempExtractDir = path.join(
        engine.cacheDir,
        'tmp',
        `tgz-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      );
      await extractTarballSafely(localTgz, tempExtractDir);
      auditDir = tempExtractDir;
    } else if (targetDesc.git) {
      targetMeta.mode = 'git';
      targetMeta.input = targetDesc.git;
      const gitInfo = await prepareGitDirectory(targetDesc.git, engine.cacheDir);
      auditDir = gitInfo.targetDir;
      targetMeta.git = { repoUrl: gitInfo.repoUrl, branch: gitInfo.branch, subdir: gitInfo.subdir };
    } else if (targetDesc.dir) {
      targetMeta.mode = 'dir';
      targetMeta.input = targetDesc.dir;
      const resolvedDir = path.resolve(targetDesc.dir);
      if (isForbiddenPath(resolvedDir)) {
        throw new Error(`Refusing forbidden directory path: ${resolvedDir}`);
      }
      if (!existsSync(resolvedDir)) {
        throw new Error(`Directory does not exist: ${resolvedDir}`);
      }
      auditDir = resolvedDir;
    } else {
      throw new Error('No target specified (expected one of npm, tgz, git, dir)');
    }

    // 1. Static source, manifest, binary, skill & CLI scan
    const staticScan = await scanPackageDirectory(auditDir);
    targetMeta.name = targetMeta.name || staticScan.pkgJson?.name || path.basename(staticScan.resolvedRootDir);
    targetMeta.version = targetMeta.version || staticScan.pkgJson?.version || '0.0.0-unversioned';
    if (!targetMeta.id) {
      targetMeta.id = `${targetMeta.name}@${targetMeta.version}`;
    }

    // 2. Recursive NPM + Recursive PyPI Dependency Resolution (in parallel!)
    const [npmTree, pypiTree] = await Promise.all([
      engine.resolveNpmTree({
        rootPkgJson: staticScan.pkgJson,
        rootDir: targetMeta.mode === 'dir' ? staticScan.resolvedRootDir : auditDir,
        npxSpecs: staticScan.discoveredSeeds.npxSpecs,
        includeBundledDevCandidates: staticScan.substance.hasBundledDistArtifact
      }),
      engine.resolvePyPITree(staticScan.discoveredSeeds.pythonSeeds)
    ]);

    // 3. Synthesize 4-Redline Enterprise Audit Verdict
    const verdict = synthesizeRedlineVerdict({
      targetMeta,
      staticScan,
      npmTree,
      pypiTree,
      verifyDepLicenses: engine.verifyDepLicenses
    });

    return {
      auditStatus: 'COMPLETED',
      auditedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      target: targetMeta,
      verdict,
      details: {
        ownLicense: staticScan.ownLicense,
        substance: staticScan.substance,
        hostCoupling: staticScan.hostCoupling,
        discoveredSeeds: staticScan.discoveredSeeds,
        systemBinaries: staticScan.systemBinaries,
        vendoredBinaries: staticScan.vendoredBinaries,
        copiedCopyleftHeaders: staticScan.copiedCopyleftHeaders,
        npmDependencies: npmTree,
        pypiDependencies: pypiTree
      }
    };
  } catch (err) {
    return {
      auditStatus: 'ERROR',
      auditedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      target: {
        id: targetDesc.id || targetDesc.npm || targetDesc.tgz || targetDesc.git || targetDesc.dir || 'unknown',
        input: targetDesc
      },
      error: err.message
    };
  } finally {
    if (tempExtractDir) {
      await fs.rm(tempExtractDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function normalizeBatchRecord(rec) {
  if (rec.npm || rec.tgz || rec.git || rec.dir) return rec;
  const target = rec.install_target || rec.target || rec.source;
  if (!target) return rec;
  const s = String(target).trim();
  if (/\.tgz$|\.tar\.gz$/i.test(s)) return { id: rec.id, tgz: s };
  if (/^(?:git\+|https?:\/\/github\.com\/|github:)/i.test(s) || /\.git(?:[@#]|$)/i.test(s)) {
    return { id: rec.id, git: s };
  }
  if (s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) {
    return { id: rec.id, dir: s };
  }
  return { id: rec.id, npm: s };
}

async function runBatch(batchFilePath, opts, engine) {
  const resolvedBatch = path.resolve(batchFilePath);
  if (isForbiddenPath(resolvedBatch)) {
    throw new Error(`Refusing forbidden batch input path: ${resolvedBatch}`);
  }
  const raw = (await fs.readFile(resolvedBatch, 'utf8')).trim();
  let items = [];
  if (raw.startsWith('[')) {
    items = JSON.parse(raw);
  } else {
    items = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  const normalized = items.map(normalizeBatchRecord);
  const results = new Array(normalized.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= normalized.length) break;
      results[idx] = await auditSingleTarget(normalized[idx], engine);
    }
  }

  const workerCount = Math.min(opts.concurrency, Math.max(1, normalized.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const targetCount = [opts.npm, opts.tgz, opts.git, opts.dir, opts.batch].filter(Boolean).length;
  if (targetCount !== 1) {
    printHelp();
    throw new Error('Specify exactly one target mode: --npm, --tgz, --git, --dir, or --batch');
  }

  if (opts.out && isForbiddenPath(path.resolve(opts.out))) {
    throw new Error(`Refusing forbidden output path: ${opts.out}`);
  }

  const engine = new DependencyAuditEngine({
    cacheDir: opts.cacheDir,
    verifyDepLicenses: opts.verifyDepLicenses,
    maxDepth: opts.maxDepth,
    offline: opts.offline
  });
  await engine.initCacheDirs();

  if (opts.batch) {
    const results = await runBatch(opts.batch, opts, engine);
    if (opts.out) {
      await fs.mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
      if (opts.out.endsWith('.jsonl')) {
        const lines = results.map((r) => JSON.stringify(r)).join('\n') + '\n';
        await fs.writeFile(opts.out, lines, 'utf8');
      } else {
        await fs.writeFile(opts.out, JSON.stringify(results, null, 2) + '\n', 'utf8');
      }
    } else {
      for (const r of results) {
        process.stdout.write(JSON.stringify(r) + '\n');
      }
    }
    return;
  }

  const report = await auditSingleTarget(
    { npm: opts.npm, tgz: opts.tgz, git: opts.git, dir: opts.dir },
    engine
  );

  const formatted = JSON.stringify(report, null, 2) + '\n';
  if (opts.out) {
    await fs.mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await fs.writeFile(opts.out, formatted, 'utf8');
  } else {
    process.stdout.write(formatted);
  }

  if (report.auditStatus === 'ERROR') {
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[audit_package] Fatal error: ${err.message}`);
    process.exit(1);
  });
}
