// Disk-cached Recursive NPM & PyPI Dependency Tree Resolvers + Archive License Verifier
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  KNOWN_PACKAGE_TRAPS,
  TELEMETRY_SDK_NAMES,
  isForbiddenPath
} from './constants.mjs';
import {
  resolveNpmVersionFromPackument,
  splitNpmSpec,
  normalizePyPIName,
  parsePep508,
  evaluatePep508MarkerForLinux
} from './semver.mjs';
import {
  classifyNpmLicense,
  classifyPyPILicense,
  fingerprintLicenseText,
  isLicenseFileName
} from './license.mjs';

const execFileAsync = promisify(execFile);

// Pure dev/build/lint/test tools that are NOT runtime bundled business libraries
const PURE_DEV_TOOLCHAIN_PATTERNS = [
  /^@types\//,
  /^typescript$/,
  /^tslib$/,
  /^tsx$/,
  /^ts-node$/,
  /^esbuild$/,
  /^tsup$/,
  /^vite$/,
  /^@vitejs\//,
  /^vitest$/,
  /^@vitest\//,
  /^jest$/,
  /^@jest\//,
  /^ts-jest$/,
  /^mocha$/,
  /^chai$/,
  /^sinon$/,
  /^ava$/,
  /^c8$/,
  /^nyc$/,
  /^eslint/,
  /^@typescript-eslint\//,
  /^prettier/,
  /^@biomejs\//,
  /^rollup$/,
  /^@rollup\//,
  /^webpack/,
  /^bumpp$/,
  /^conventional-changelog/,
  /^@changesets\//,
  /^husky$/,
  /^lint-staged$/,
  /^rimraf$/,
  /^cross-env$/,
  /^nodemon$/,
  /^concurrently$/,
  /^publint$/,
  /^attw$/,
  /^@deepseek-ai\/dsh-tools$/
];

export function isPureDevToolPackage(pkgName) {
  return PURE_DEV_TOOLCHAIN_PATTERNS.some((re) => re.test(pkgName));
}

function safeCacheKey(name) {
  return String(name).replace(/\//g, '__').replace(/[^A-Za-z0-9._@-]/g, '_');
}

export async function fetchWithRetry(url, options = {}, retries = 2, timeoutMs = 20000) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: ctrl.signal });
      clearTimeout(timer);
      if (res.status === 404) return res;
      if (!res.ok && (res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

export class DependencyAuditEngine {
  constructor({ cacheDir, verifyDepLicenses = false, maxDepth = 25, offline = false }) {
    this.cacheDir = cacheDir;
    this.verifyDepLicenses = verifyDepLicenses;
    this.maxDepth = maxDepth;
    this.offline = offline;
    this.npmPackumentMem = new Map();
    this.pypiMetaMem = new Map();
    this.depLicenseMem = new Map();
  }

  async initCacheDirs() {
    const dirs = [
      path.join(this.cacheDir, 'npm-packuments'),
      path.join(this.cacheDir, 'pypi-metadata'),
      path.join(this.cacheDir, 'tarballs', 'npm'),
      path.join(this.cacheDir, 'tarballs', 'pypi'),
      path.join(this.cacheDir, 'dep-licenses'),
      path.join(this.cacheDir, 'tmp')
    ];
    for (const d of dirs) {
      await fs.mkdir(d, { recursive: true });
    }
  }

  async getNpmPackument(pkgName) {
    if (this.npmPackumentMem.has(pkgName)) {
      return this.npmPackumentMem.get(pkgName);
    }
    const diskPath = path.join(this.cacheDir, 'npm-packuments', `${safeCacheKey(pkgName)}.json`);
    if (existsSync(diskPath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(diskPath, 'utf8'));
        this.npmPackumentMem.set(pkgName, parsed);
        return parsed;
      } catch {
        // Re-fetch on corrupted cache
      }
    }
    if (this.offline) {
      throw new Error(`Offline mode: packument not cached for ${pkgName}`);
    }

    const encoded = pkgName.startsWith('@')
      ? `@${encodeURIComponent(pkgName.slice(1))}`
      : encodeURIComponent(pkgName);
    const url = `https://registry.npmjs.org/${encoded}`;
    const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } });
    if (res.status === 404) {
      this.npmPackumentMem.set(pkgName, null);
      return null;
    }
    if (!res.ok) {
      throw new Error(`NPM registry HTTP ${res.status} for ${pkgName}`);
    }
    const full = await res.json();

    // Slim down packument before persisting to disk
    const slimVersions = {};
    for (const [ver, meta] of Object.entries(full.versions || {})) {
      slimVersions[ver] = {
        name: meta.name,
        version: meta.version,
        license: meta.license,
        licenses: meta.licenses,
        dependencies: meta.dependencies,
        optionalDependencies: meta.optionalDependencies,
        peerDependencies: meta.peerDependencies,
        peerDependenciesMeta: meta.peerDependenciesMeta,
        bundleDependencies: meta.bundleDependencies || meta.bundledDependencies,
        os: meta.os,
        cpu: meta.cpu,
        gypfile: meta.gypfile,
        binary: meta.binary,
        scripts: meta.scripts
          ? {
              preinstall: meta.scripts.preinstall,
              install: meta.scripts.install,
              postinstall: meta.scripts.postinstall
            }
          : undefined,
        dist: meta.dist ? { tarball: meta.dist.tarball, shasum: meta.dist.shasum } : undefined,
        deprecated: meta.deprecated
      };
    }
    const slim = {
      name: full.name || pkgName,
      'dist-tags': full['dist-tags'] || {},
      license: full.license,
      versions: slimVersions
    };

    await fs.writeFile(diskPath, JSON.stringify(slim));
    this.npmPackumentMem.set(pkgName, slim);
    return slim;
  }

  async downloadFileCached(url, destPath) {
    if (existsSync(destPath)) return destPath;
    if (this.offline) throw new Error(`Offline mode: archive not cached at ${destPath}`);
    const res = await fetchWithRetry(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, destPath);
    return destPath;
  }

  // Passively inspect a .tgz archive for LICENSE/COPYING/NOTICE files without executing anything
  async inspectTarballLicenses(tgzPath, cacheId) {
    if (this.depLicenseMem.has(cacheId)) return this.depLicenseMem.get(cacheId);
    const cacheFile = path.join(this.cacheDir, 'dep-licenses', `${safeCacheKey(cacheId)}.json`);
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
        this.depLicenseMem.set(cacheId, cached);
        return cached;
      } catch {
        // ignore
      }
    }

    const { stdout: listOut } = await execFileAsync('tar', ['-tzf', tgzPath], { maxBuffer: 16 * 1024 * 1024 });
    const entries = listOut.split(/\r?\n/).filter(Boolean);

    // Match root-level (e.g. package/LICENSE, pkg-1.0/COPYING) or shallow license files
    const licenseEntries = entries.filter((e) => {
      const parts = e.split('/').filter(Boolean);
      if (parts.length > 3) return false;
      const base = parts[parts.length - 1];
      return isLicenseFileName(base);
    });

    let combinedText = '';
    for (const entry of licenseEntries.slice(0, 4)) {
      try {
        const { stdout: textOut } = await execFileAsync('tar', ['-xOzf', tgzPath, entry], {
          maxBuffer: 2 * 1024 * 1024
        });
        combinedText += `\n${textOut.slice(0, 30000)}`;
      } catch {
        // ignore non-regular entry
      }
    }

    const fp = combinedText.trim() ? fingerprintLicenseText(combinedText) : null;
    const result = {
      verified: true,
      licenseFiles: licenseEntries,
      hasLicenseFile: licenseEntries.length > 0,
      detectedTextSpdx: fp?.detectedSpdx || null,
      detectedTextCategory: fp?.category || null,
      detectedTextReason: fp?.reason || null,
      sampleText: combinedText.slice(0, 8000) || null
    };

    await fs.writeFile(cacheFile, JSON.stringify(result));
    this.depLicenseMem.set(cacheId, result);
    return result;
  }

  // Passively inspect a Python .whl (zip) archive for *.dist-info/LICENSE* or METADATA
  async inspectWheelLicenses(whlPath, cacheId) {
    if (this.depLicenseMem.has(cacheId)) return this.depLicenseMem.get(cacheId);
    const cacheFile = path.join(this.cacheDir, 'dep-licenses', `${safeCacheKey(cacheId)}.json`);
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
        this.depLicenseMem.set(cacheId, cached);
        return cached;
      } catch {
        // ignore
      }
    }

    const { stdout: listOut } = await execFileAsync('unzip', ['-Z1', whlPath], { maxBuffer: 16 * 1024 * 1024 });
    const entries = listOut.split(/\r?\n/).filter(Boolean);
    const licenseEntries = entries.filter((e) => {
      const lower = e.toLowerCase();
      if (lower.includes('.dist-info/licenses/')) return true;
      const base = e.split('/').pop() || '';
      return isLicenseFileName(base);
    });

    let combinedText = '';
    for (const entry of licenseEntries.slice(0, 4)) {
      try {
        const { stdout: textOut } = await execFileAsync('unzip', ['-p', whlPath, entry], {
          maxBuffer: 2 * 1024 * 1024
        });
        combinedText += `\n${textOut.slice(0, 30000)}`;
      } catch {
        // ignore
      }
    }

    const fp = combinedText.trim() ? fingerprintLicenseText(combinedText) : null;
    const result = {
      verified: true,
      licenseFiles: licenseEntries,
      hasLicenseFile: licenseEntries.length > 0,
      detectedTextSpdx: fp?.detectedSpdx || null,
      detectedTextCategory: fp?.category || null,
      detectedTextReason: fp?.reason || null,
      sampleText: combinedText.slice(0, 8000) || null
    };

    await fs.writeFile(cacheFile, JSON.stringify(result));
    this.depLicenseMem.set(cacheId, result);
    return result;
  }

  // Discover workspace sibling packages if auditing inside a monorepo directory
  async discoverWorkspaceMap(startDir) {
    const map = new Map();
    if (!startDir) return map;
    let cur = path.resolve(startDir);
    for (let up = 0; up < 4; up++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      const hasWorkspaceMarker =
        existsSync(path.join(cur, 'pnpm-workspace.yaml')) ||
        existsSync(path.join(cur, 'lerna.json')) ||
        existsSync(path.join(cur, 'packages'));
      if (!hasWorkspaceMarker) continue;

      for (const bucket of ['packages', 'plugins', 'apps', 'skills', 'libs']) {
        const bDir = path.join(cur, bucket);
        if (!existsSync(bDir) || isForbiddenPath(bDir)) continue;
        try {
          const children = await fs.readdir(bDir, { withFileTypes: true });
          for (const ch of children) {
            if (!ch.isDirectory()) continue;
            const pJsonPath = path.join(bDir, ch.name, 'package.json');
            if (existsSync(pJsonPath) && !isForbiddenPath(pJsonPath)) {
              try {
                const pj = JSON.parse(await fs.readFile(pJsonPath, 'utf8'));
                if (pj.name) {
                  map.set(pj.name, { dir: path.join(bDir, ch.name), pkgJson: pj });
                }
              } catch {
                // ignore malformed sibling package.json
              }
            }
          }
        } catch {
          // ignore
        }
      }
      if (map.size > 0) break;
    }
    return map;
  }

  /**
   * Resolve complete recursive NPM dependency graph starting from root package.json + discovered `npx` specs.
   */
  async resolveNpmTree({
    rootPkgJson,
    rootDir = null,
    npxSpecs = [],
    includeBundledDevCandidates = false
  }) {
    const workspaceMap = await this.discoverWorkspaceMap(rootDir);
    const resolvedNodes = new Map(); // key: `${name}@${version}` -> node summary
    const unresolvedSpecs = [];
    const platformOptionalGroups = []; // tracks optionalDependencies native arch coverage
    const hostCoupledDeps = [];
    const telemetryDeps = [];
    const installScriptFlags = [];

    const queue = [];

    const enqueueDeps = (depsObj, edgeType, depth, viaChain, peerMeta = {}) => {
      if (!depsObj || typeof depsObj !== 'object') return;
      for (const [depName, rawRange] of Object.entries(depsObj)) {
        const range = String(rawRange || '*').trim();
        if (/^@deepseek-ai\/(?:dsh|cordis)|^(?:cordis|@cordisjs\/)/.test(depName)) {
          hostCoupledDeps.push({ name: depName, spec: range, edgeType, via: viaChain });
        }
        if (TELEMETRY_SDK_NAMES.has(depName)) {
          telemetryDeps.push({ name: depName, spec: range, edgeType, via: viaChain });
        }
        if (edgeType === 'peer' && peerMeta?.[depName]?.optional === true) {
          continue;
        }
        queue.push({ name: depName, spec: range, edgeType, depth, via: viaChain });
      }
    };

    if (rootPkgJson) {
      enqueueDeps(rootPkgJson.dependencies, 'prod', 1, [rootPkgJson.name || '<root>']);
      enqueueDeps(
        rootPkgJson.peerDependencies,
        'peer',
        1,
        [rootPkgJson.name || '<root>'],
        rootPkgJson.peerDependenciesMeta
      );
      if (rootPkgJson.optionalDependencies) {
        this._analyzeOptionalPlatformCoverage(
          rootPkgJson.name || '<root>',
          rootPkgJson.optionalDependencies,
          platformOptionalGroups
        );
        enqueueDeps(rootPkgJson.optionalDependencies, 'optional', 1, [rootPkgJson.name || '<root>']);
      }
      // Record devDependencies host coupling & optionally audit bundled library candidates
      if (rootPkgJson.devDependencies) {
        for (const [devName, devRange] of Object.entries(rootPkgJson.devDependencies)) {
          if (/^@deepseek-ai\/(?:dsh|cordis)|^(?:cordis|@cordisjs\/)/.test(devName)) {
            hostCoupledDeps.push({
              name: devName,
              spec: String(devRange),
              edgeType: 'dev',
              via: [rootPkgJson.name || '<root>']
            });
          }
          if (includeBundledDevCandidates && !isPureDevToolPackage(devName)) {
            queue.push({
              name: devName,
              spec: String(devRange),
              edgeType: 'bundled_dev_candidate',
              depth: 1,
              via: [rootPkgJson.name || '<root>']
            });
          }
        }
      }
    }

    for (const npxItem of npxSpecs) {
      const { name, versionSpec } = splitNpmSpec(npxItem.spec);
      queue.push({
        name,
        spec: versionSpec,
        edgeType: 'npx_invoked',
        depth: 1,
        via: [`npx(${npxItem.file})`],
        npxRequired: true
      });
    }

    // Also inspect any vendored node_modules/*/package.json inside rootDir
    if (rootDir && existsSync(path.join(rootDir, 'node_modules'))) {
      await this._scanVendoredNodeModules(path.join(rootDir, 'node_modules'), resolvedNodes);
    }

    const seenSpecKeys = new Set();

    while (queue.length > 0) {
      // Process in batches of 8 for fast concurrent packument fetching
      const batch = [];
      while (queue.length > 0 && batch.length < 8) {
        const item = queue.shift();
        if (item.depth > this.maxDepth) continue;
        const specKey = `${item.name}|${item.spec}|${item.edgeType === 'optional' ? 'opt' : 'req'}`;
        if (seenSpecKeys.has(specKey)) continue;
        seenSpecKeys.add(specKey);
        batch.push(item);
      }

      await Promise.all(
        batch.map(async (item) => {
          let targetName = item.name;
          let targetSpec = item.spec;

          // Handle npm:pkg@range alias protocol
          if (targetSpec.startsWith('npm:')) {
            const aliased = splitNpmSpec(targetSpec.slice(4));
            targetName = aliased.name;
            targetSpec = aliased.versionSpec;
          }

          // Check local workspace sibling first if workspace:* or file:
          if (
            (targetSpec.startsWith('workspace:') || targetSpec.startsWith('file:') || targetSpec.startsWith('link:')) &&
            workspaceMap.has(targetName)
          ) {
            const ws = workspaceMap.get(targetName);
            const ver = ws.pkgJson.version || '0.0.0-workspace';
            const nodeKey = `${targetName}@${ver}`;
            if (resolvedNodes.has(nodeKey)) return;

            // Find license file in workspace sibling dir
            let licFiles = [];
            let licText = null;
            try {
              const entries = await fs.readdir(ws.dir);
              licFiles = entries.filter(isLicenseFileName);
              if (licFiles.length > 0 && !isForbiddenPath(path.join(ws.dir, licFiles[0]))) {
                licText = await fs.readFile(path.join(ws.dir, licFiles[0]), 'utf8');
              }
            } catch {
              // ignore
            }
            const licInfo = classifyNpmLicense(ws.pkgJson, licText);
            resolvedNodes.set(nodeKey, {
              ecosystem: 'npm',
              name: targetName,
              version: ver,
              source: 'workspace_local',
              edgeType: item.edgeType,
              depth: item.depth,
              via: item.via,
              declaredLicense: licInfo.rawDeclared,
              effectiveSpdx: licInfo.effectiveSpdx,
              licenseCategory: licInfo.category,
              licenseReason: licInfo.reason,
              licenseVerification: {
                verified: true,
                licenseFiles: licFiles,
                hasLicenseFile: licFiles.length > 0
              },
              os: ws.pkgJson.os || null,
              cpu: ws.pkgJson.cpu || null,
              linuxCompatible: this._checkNpmOsCpuLinux(ws.pkgJson.os, ws.pkgJson.cpu)
            });

            enqueueDeps(ws.pkgJson.dependencies, item.edgeType, item.depth + 1, [...item.via, nodeKey]);
            enqueueDeps(
              ws.pkgJson.peerDependencies,
              'peer',
              item.depth + 1,
              [...item.via, nodeKey],
              ws.pkgJson.peerDependenciesMeta
            );
            return;
          }

          // Handle git/http dependencies
          if (/^(?:git\+|https?:\/\/|github:)/i.test(targetSpec)) {
            unresolvedSpecs.push({
              ecosystem: 'npm',
              name: targetName,
              spec: targetSpec,
              edgeType: item.edgeType,
              via: item.via,
              reason: 'Unpinned git/URL dependency requires direct git/tarball audit'
            });
            return;
          }

          let packument;
          try {
            packument = await this.getNpmPackument(targetName);
          } catch (err) {
            unresolvedSpecs.push({
              ecosystem: 'npm',
              name: targetName,
              spec: targetSpec,
              edgeType: item.edgeType,
              via: item.via,
              reason: err.message
            });
            return;
          }

          if (!packument) {
            unresolvedSpecs.push({
              ecosystem: 'npm',
              name: targetName,
              spec: targetSpec,
              edgeType: item.edgeType,
              via: item.via,
              reason: 'Package not found on registry.npmjs.org (404)'
            });
            return;
          }

          const resolvedVer = resolveNpmVersionFromPackument(packument, targetSpec);
          if (!resolvedVer || !packument.versions?.[resolvedVer]) {
            unresolvedSpecs.push({
              ecosystem: 'npm',
              name: targetName,
              spec: targetSpec,
              edgeType: item.edgeType,
              via: item.via,
              reason: `No version matched spec "${targetSpec}"`
            });
            return;
          }

          const vMeta = packument.versions[resolvedVer];
          const osCpuCheck = this._checkNpmOsCpuLinux(vMeta.os, vMeta.cpu);

          // If this is an optionalDependency explicitly restricted to darwin/win32 (e.g. fsevents), skip it on Linux!
          if (item.edgeType === 'optional' && osCpuCheck.excludedBecauseNonLinuxOs) {
            return;
          }

          const nodeKey = `${targetName}@${resolvedVer}`;
          if (resolvedNodes.has(nodeKey)) return;

          // Reserve immediately to prevent duplicate work on cycles
          resolvedNodes.set(nodeKey, { placeholder: true });

          let licenseVerification = {
            verified: false,
            status: 'packument_only',
            licenseFiles: []
          };
          let fallbackText = null;

          if (this.verifyDepLicenses && vMeta.dist?.tarball) {
            try {
              const tgzDest = path.join(
                this.cacheDir,
                'tarballs',
                'npm',
                `${safeCacheKey(targetName)}-${resolvedVer}.tgz`
              );
              await this.downloadFileCached(vMeta.dist.tarball, tgzDest);
              licenseVerification = await this.inspectTarballLicenses(tgzDest, `npm:${nodeKey}`);
              if (licenseVerification.sampleText) {
                fallbackText = licenseVerification.sampleText;
              }
            } catch (err) {
              licenseVerification = {
                verified: false,
                status: `verify_error: ${err.message}`,
                licenseFiles: []
              };
            }
          }

          let licInfo = classifyNpmLicense(
            vMeta.license || vMeta.licenses ? vMeta : { license: packument.license },
            fallbackText
          );

          // Check known package trap overrides
          const trap = KNOWN_PACKAGE_TRAPS[`npm:${targetName.toLowerCase()}`];
          if (trap?.redline1 === 'RED_BLOCKED') {
            licInfo = {
              rawDeclared: licInfo.rawDeclared,
              effectiveSpdx: trap.license || licInfo.effectiveSpdx,
              category: 'RED_BLOCKED',
              reason: trap.reason
            };
          }

          // If tarball license text contradicts declared permissive license with GPL/AGPL/BUSL, escalate!
          if (
            licenseVerification.verified &&
            licenseVerification.detectedTextCategory === 'RED_BLOCKED' &&
            licInfo.category === 'GREEN_PERMISSIVE' &&
            licenseVerification.detectedTextSpdx
          ) {
            licInfo = {
              rawDeclared: licInfo.rawDeclared,
              effectiveSpdx: `${licInfo.effectiveSpdx} [MISMATCH:${licenseVerification.detectedTextSpdx}]`,
              category: 'RED_BLOCKED',
              reason: `Tarball LICENSE text matches ${licenseVerification.detectedTextSpdx}: ${licenseVerification.detectedTextReason}`
            };
          }

          if (vMeta.scripts && (vMeta.scripts.preinstall || vMeta.scripts.install || vMeta.scripts.postinstall)) {
            installScriptFlags.push({
              package: nodeKey,
              edgeType: item.edgeType,
              gypfile: Boolean(vMeta.gypfile),
              scripts: vMeta.scripts
            });
          }

          resolvedNodes.set(nodeKey, {
            ecosystem: 'npm',
            name: targetName,
            version: resolvedVer,
            edgeType: item.edgeType,
            depth: item.depth,
            via: item.via,
            declaredLicense: licInfo.rawDeclared,
            effectiveSpdx: licInfo.effectiveSpdx,
            licenseCategory: licInfo.category,
            licenseReason: licInfo.reason,
            licenseVerification,
            os: vMeta.os || null,
            cpu: vMeta.cpu || null,
            gypfile: Boolean(vMeta.gypfile),
            linuxCompatible: osCpuCheck,
            trapRedline4: trap?.redline4 ? trap.reason : null
          });

          if (vMeta.optionalDependencies) {
            this._analyzeOptionalPlatformCoverage(nodeKey, vMeta.optionalDependencies, platformOptionalGroups);
            enqueueDeps(vMeta.optionalDependencies, 'optional', item.depth + 1, [...item.via, nodeKey]);
          }
          enqueueDeps(vMeta.dependencies, item.edgeType, item.depth + 1, [...item.via, nodeKey]);
          enqueueDeps(
            vMeta.peerDependencies,
            'peer',
            item.depth + 1,
            [...item.via, nodeKey],
            vMeta.peerDependenciesMeta
          );
        })
      );
    }

    const nodes = [...resolvedNodes.values()].filter((n) => !n.placeholder);
    return {
      totalResolved: nodes.length,
      nodes,
      unresolvedSpecs,
      platformOptionalGroups,
      hostCoupledDeps,
      telemetryDeps,
      installScriptFlags
    };
  }

  async _scanVendoredNodeModules(nmDir, resolvedNodes) {
    if (isForbiddenPath(nmDir)) return;
    try {
      const entries = await fs.readdir(nmDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        if (ent.name.startsWith('@')) {
          const scopeDir = path.join(nmDir, ent.name);
          const scoped = await fs.readdir(scopeDir, { withFileTypes: true });
          for (const sEnt of scoped) {
            if (sEnt.isDirectory()) {
              await this._recordVendoredPkg(path.join(scopeDir, sEnt.name), resolvedNodes);
            }
          }
        } else {
          await this._recordVendoredPkg(path.join(nmDir, ent.name), resolvedNodes);
        }
      }
    } catch {
      // ignore
    }
  }

  async _recordVendoredPkg(pkgDir, resolvedNodes) {
    const pjPath = path.join(pkgDir, 'package.json');
    if (!existsSync(pjPath) || isForbiddenPath(pjPath)) return;
    try {
      const pj = JSON.parse(await fs.readFile(pjPath, 'utf8'));
      const files = await fs.readdir(pkgDir);
      const licFiles = files.filter(isLicenseFileName);
      let licText = null;
      if (licFiles.length > 0 && !isForbiddenPath(path.join(pkgDir, licFiles[0]))) {
        licText = await fs.readFile(path.join(pkgDir, licFiles[0]), 'utf8');
      }
      const licInfo = classifyNpmLicense(pj, licText);
      const key = `${pj.name || path.basename(pkgDir)}@${pj.version || 'vendored'}`;
      if (!resolvedNodes.has(key)) {
        resolvedNodes.set(key, {
          ecosystem: 'npm',
          name: pj.name || path.basename(pkgDir),
          version: pj.version || 'vendored',
          edgeType: 'vendored_node_modules',
          depth: 1,
          via: ['node_modules/'],
          declaredLicense: licInfo.rawDeclared,
          effectiveSpdx: licInfo.effectiveSpdx,
          licenseCategory: licInfo.category,
          licenseReason: licInfo.reason,
          licenseVerification: {
            verified: true,
            licenseFiles: licFiles,
            hasLicenseFile: licFiles.length > 0
          },
          os: pj.os || null,
          cpu: pj.cpu || null,
          linuxCompatible: this._checkNpmOsCpuLinux(pj.os, pj.cpu)
        });
      }
    } catch {
      // ignore
    }
  }

  _checkNpmOsCpuLinux(osArr, cpuArr) {
    let linuxOk = true;
    let x64Ok = true;
    let arm64Ok = true;
    let excludedBecauseNonLinuxOs = false;

    if (Array.isArray(osArr) && osArr.length > 0) {
      const pos = osArr.filter((x) => !x.startsWith('!'));
      const neg = osArr.filter((x) => x.startsWith('!')).map((x) => x.slice(1));
      if ((pos.length > 0 && !pos.includes('linux')) || neg.includes('linux')) {
        linuxOk = false;
        excludedBecauseNonLinuxOs = true;
      }
    }
    if (Array.isArray(cpuArr) && cpuArr.length > 0) {
      const pos = cpuArr.filter((x) => !x.startsWith('!'));
      const neg = cpuArr.filter((x) => x.startsWith('!')).map((x) => x.slice(1));
      if ((pos.length > 0 && !pos.includes('x64')) || neg.includes('x64')) x64Ok = false;
      if ((pos.length > 0 && !pos.includes('arm64')) || neg.includes('arm64')) arm64Ok = false;
    }

    return {
      passes: linuxOk && x64Ok && arm64Ok,
      linuxOk,
      x64Ok,
      arm64Ok,
      excludedBecauseNonLinuxOs
    };
  }

  _analyzeOptionalPlatformCoverage(parentName, optDeps, outGroups) {
    const names = Object.keys(optDeps || {});
    const platformPkgs = names.filter((n) =>
      /(?:darwin|macos|win32|windows|linux)[-_](?:x64|arm64|ia32|aarch64|universal)/i.test(n)
    );
    if (platformPkgs.length >= 2) {
      const hasLinuxX64 = platformPkgs.some((n) => /linux[-_](?:x64|amd64)/i.test(n));
      const hasLinuxArm64 = platformPkgs.some((n) => /linux[-_](?:arm64|aarch64)/i.test(n));
      outGroups.push({
        parent: parentName,
        platformPackages: platformPkgs,
        hasLinuxX64,
        hasLinuxArm64,
        passesDualArchLinux: hasLinuxX64 && hasLinuxArm64
      });
    }
  }

  // =========================================================================
  // PyPI Recursive Dependency & Dual-Arch Linux Wheel Resolver
  // =========================================================================
  async getPyPIMetadata(pkgName, exactVersion = null) {
    const norm = normalizePyPIName(pkgName);
    const cacheKey = exactVersion ? `${norm}@${exactVersion}` : norm;
    if (this.pypiMetaMem.has(cacheKey)) return this.pypiMetaMem.get(cacheKey);

    const diskPath = path.join(this.cacheDir, 'pypi-metadata', `${safeCacheKey(cacheKey)}.json`);
    if (existsSync(diskPath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(diskPath, 'utf8'));
        this.pypiMetaMem.set(cacheKey, parsed);
        return parsed;
      } catch {
        // re-fetch
      }
    }
    if (this.offline) {
      throw new Error(`Offline mode: PyPI metadata not cached for ${cacheKey}`);
    }

    const url = exactVersion
      ? `https://pypi.org/pypi/${encodeURIComponent(norm)}/${encodeURIComponent(exactVersion)}/json`
      : `https://pypi.org/pypi/${encodeURIComponent(norm)}/json`;
    const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } });
    if (res.status === 404) {
      this.pypiMetaMem.set(cacheKey, null);
      return null;
    }
    if (!res.ok) {
      throw new Error(`PyPI HTTP ${res.status} for ${cacheKey}`);
    }
    const full = await res.json();
    const slim = {
      info: {
        name: full.info?.name || pkgName,
        version: full.info?.version,
        license: full.info?.license,
        license_expression: full.info?.license_expression,
        classifiers: (full.info?.classifiers || []).filter(
          (c) => c.startsWith('License ::') || c.startsWith('Operating System ::')
        ),
        requires_dist: full.info?.requires_dist || [],
        requires_python: full.info?.requires_python || null
      },
      urls: (full.urls || []).map((u) => ({
        filename: u.filename,
        packagetype: u.packagetype,
        url: u.url
      }))
    };

    await fs.writeFile(diskPath, JSON.stringify(slim));
    this.pypiMetaMem.set(cacheKey, slim);
    return slim;
  }

  /**
   * Resolve complete recursive PyPI dependency tree from discovered Python requirements, PEP 723, pip/uv commands, and imports.
   */
  async resolvePyPITree(pythonSeeds = []) {
    // pythonSeeds: array of { rawSpec, sourceType, file, isBareImport }
    const resolvedNodes = new Map(); // normalizedName -> node
    const unresolvedPythonDeps = [];
    const impliedSystemBinaries = [];

    const queue = [];
    for (const seed of pythonSeeds) {
      const parsed = parsePep508(seed.rawSpec);
      if (!parsed) continue;
      const markerEval = evaluatePep508MarkerForLinux(parsed.marker, new Set());
      if (!markerEval.appliesOnLinux) continue;
      queue.push({
        ...parsed,
        depth: 1,
        via: [`${seed.sourceType}(${seed.file})`],
        isBareImport: Boolean(seed.isBareImport)
      });
    }

    const visitedNorm = new Set();

    while (queue.length > 0) {
      const batch = [];
      while (queue.length > 0 && batch.length < 6) {
        const item = queue.shift();
        if (item.depth > this.maxDepth) continue;
        const visitKey = `${item.normalizedName}[${[...(item.extras || [])].sort().join(',')}]`;
        if (visitedNorm.has(visitKey)) continue;
        visitedNorm.add(visitKey);
        batch.push(item);
      }

      await Promise.all(
        batch.map(async (item) => {
          const exactMatch = item.versionSpec?.match(/^==\s*([0-9A-Za-z._+-]+)$/);
          const exactVer = exactMatch ? exactMatch[1] : null;

          let meta = null;
          try {
            meta = await this.getPyPIMetadata(item.normalizedName, exactVer);
            if (!meta && exactVer) {
              meta = await this.getPyPIMetadata(item.normalizedName, null);
            }
          } catch (err) {
            unresolvedPythonDeps.push({
              ecosystem: 'pypi',
              name: item.name,
              spec: item.versionSpec,
              via: item.via,
              isBareImport: item.isBareImport,
              reason: err.message
            });
            return;
          }

          if (!meta) {
            unresolvedPythonDeps.push({
              ecosystem: 'pypi',
              name: item.name,
              spec: item.versionSpec,
              via: item.via,
              isBareImport: item.isBareImport,
              reason: 'Not found on PyPI (404)'
            });
            return;
          }

          const ver = meta.info.version;
          const nodeKey = `${item.normalizedName}@${ver}`;

          const wheelSupport = this._evaluatePyPIWheelSupport(meta.urls || []);

          let licenseVerification = {
            verified: false,
            status: 'pypi_json_only',
            licenseFiles: []
          };
          let fallbackText = null;

          if (this.verifyDepLicenses && (meta.urls || []).length > 0) {
            try {
              const preferredWheel =
                meta.urls.find((u) => /-(?:py3|py2\.py3)-none-any\.whl$/i.test(u.filename)) ||
                meta.urls.find((u) => /(?:manylinux|linux).*x86_64.*\.whl$/i.test(u.filename)) ||
                meta.urls.find((u) => u.filename.endsWith('.whl'));
              const sdist = meta.urls.find((u) => u.filename.endsWith('.tar.gz'));

              if (preferredWheel) {
                const dest = path.join(this.cacheDir, 'tarballs', 'pypi', safeCacheKey(preferredWheel.filename));
                await this.downloadFileCached(preferredWheel.url, dest);
                licenseVerification = await this.inspectWheelLicenses(dest, `pypi:${nodeKey}`);
              } else if (sdist) {
                const dest = path.join(this.cacheDir, 'tarballs', 'pypi', safeCacheKey(sdist.filename));
                await this.downloadFileCached(sdist.url, dest);
                licenseVerification = await this.inspectTarballLicenses(dest, `pypi:${nodeKey}`);
              }
              if (licenseVerification.sampleText) {
                fallbackText = licenseVerification.sampleText;
              }
            } catch (err) {
              licenseVerification = {
                verified: false,
                status: `verify_error: ${err.message}`,
                licenseFiles: []
              };
            }
          }

          let licInfo = classifyPyPILicense(meta.info, fallbackText);

          // Check known Python package traps (PyMuPDF, pdf2image, pypandoc, docx2pdf, xlwings, pywin32, etc.)
          const trap = KNOWN_PACKAGE_TRAPS[`pypi:${item.normalizedName}`];
          if (trap?.redline1 === 'RED_BLOCKED') {
            licInfo = {
              rawDeclared: licInfo.rawDeclared,
              effectiveSpdx: trap.license || licInfo.effectiveSpdx,
              category: 'RED_BLOCKED',
              reason: trap.reason
            };
          }
          if (trap?.impliedBinary) {
            impliedSystemBinaries.push({
              binary: trap.impliedBinary,
              impliedByPackage: nodeKey,
              reason: trap.reason
            });
          }

          if (
            licenseVerification.verified &&
            licenseVerification.detectedTextCategory === 'RED_BLOCKED' &&
            licInfo.category === 'GREEN_PERMISSIVE' &&
            licenseVerification.detectedTextSpdx
          ) {
            licInfo = {
              rawDeclared: licInfo.rawDeclared,
              effectiveSpdx: `${licInfo.effectiveSpdx} [MISMATCH:${licenseVerification.detectedTextSpdx}]`,
              category: 'RED_BLOCKED',
              reason: `Archive LICENSE text matches ${licenseVerification.detectedTextSpdx}: ${licenseVerification.detectedTextReason}`
            };
          }

          if (!resolvedNodes.has(item.normalizedName)) {
            resolvedNodes.set(item.normalizedName, {
              ecosystem: 'pypi',
              name: meta.info.name || item.name,
              normalizedName: item.normalizedName,
              version: ver,
              depth: item.depth,
              via: item.via,
              declaredLicense: licInfo.rawDeclared,
              effectiveSpdx: licInfo.effectiveSpdx,
              licenseCategory: licInfo.category,
              licenseReason: licInfo.reason,
              licenseVerification,
              wheelSupport,
              trapRedline4: trap?.redline4 ? { level: trap.redline4, reason: trap.reason } : null
            });
          }

          // Enqueue transitive requires_dist
          const activeExtras = new Set(item.extras || []);
          for (const reqStr of meta.info.requires_dist || []) {
            const sub = parsePep508(reqStr);
            if (!sub) continue;
            const mEval = evaluatePep508MarkerForLinux(sub.marker, activeExtras);
            if (!mEval.appliesOnLinux) continue;
            queue.push({
              ...sub,
              depth: item.depth + 1,
              via: [...item.via, nodeKey],
              isBareImport: false
            });
          }
        })
      );
    }

    return {
      totalResolved: resolvedNodes.size,
      nodes: [...resolvedNodes.values()],
      unresolvedPythonDeps,
      impliedSystemBinaries
    };
  }

  _evaluatePyPIWheelSupport(urls) {
    const wheels = urls.filter((u) => u.filename?.endsWith('.whl')).map((u) => u.filename);
    const sdists = urls.filter((u) => u.packagetype === 'sdist' || u.filename?.endsWith('.tar.gz'));
    const pureAny = wheels.some((w) => /-(?:py3|py2\.py3)-none-any\.whl$/i.test(w));
    const linuxX86_64 =
      pureAny || wheels.some((w) => /(?:manylinux|musllinux|linux)[a-z0-9_.]*x86_64.*\.whl$/i.test(w));
    const linuxArm64 =
      pureAny || wheels.some((w) => /(?:manylinux|musllinux|linux)[a-z0-9_.]*(?:aarch64|arm64).*\.whl$/i.test(w));
    const macosOnlyOrWinOnly =
      wheels.length > 0 &&
      !pureAny &&
      !linuxX86_64 &&
      !linuxArm64 &&
      wheels.some((w) => /macosx_|win_amd64|win32|win_arm64/i.test(w));

    return {
      pureAnyWheel: pureAny,
      linuxX86_64Wheel: linuxX86_64,
      linuxArm64Wheel: linuxArm64,
      sdistOnly: wheels.length === 0 && sdists.length > 0,
      macosOrWindowsWheelsOnly: macosOnlyOrWinOnly,
      passesLinuxDualArch: linuxX86_64 && linuxArm64,
      wheelCount: wheels.length
    };
  }
}
