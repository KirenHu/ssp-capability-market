#!/usr/bin/env node
/**
 * SSP Offline Dependency Bundler & Recursive License Verifier (`vendor_deps.mjs`)
 *
 * Usage:
 *   node vendor_deps.mjs \
 *     --pkg-dir <path> \
 *     [--own-license <src-license-file>] [--own-spdx <SPDX>] \
 *     [--npm-deps '["pkg@1.2.3"]'] \
 *     [--pypi-deps '["pkg==1.2.3"]'] \
 *     [--bundled '[{"pkg":"core","version":"0.1.0","spdx":"Apache-2.0","license_src_path":"/abs/LICENSE"}]']
 *
 * Guarantees:
 * - Node deps installed with --ignore-scripts, zero .dylib/.dll/.exe/Mach-O/PE binaries,
 *   verbatim LICENSE/NOTICE copied for EVERY direct & transitive package into licenses/deps/.
 * - Python deps downloaded as offline Linux wheels into vendor/wheels/{linux_x86_64,linux_aarch64,common}/,
 *   zero .dylib/.dll/.exe, verbatim LICENSE/NOTICE extracted from every wheel .dist-info into licenses/deps/.
 * - Strictly permissive SPDX allowlist; zero unverified ("待核") dependencies allowed!
 * - Emits licenses/THIRD_PARTY_NOTICES.txt + licenses/recursive_deps_manifest.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const PERMISSIVE_SPDX = new Set([
  'MIT',
  'MIT-0',
  'MIT-CMU',
  'ISC',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSD-2-Clause-FreeBSD',
  'BSD-3-Clause-Clear',
  '0BSD',
  'CC0-1.0',
  'CC-BY-4.0',
  'Unlicense',
  'BlueOak-1.0.0',
  'Zlib',
  'PSF-2.0',
  'Python-2.0',
  'WTFPL',
  'Artistic-2.0',
  'BSL-1.0',
  'HPND',
  'JSON',
  'PostgreSQL',
  'NCSA',
  'X11',
  'Unicode-DFS-2016',
  'Unicode-3.0',
  'MirOS',
]);

const FORBIDDEN_EXTS = new Set(['.dylib', '.dll', '.exe', '.msi', '.app', '.dmg']);

function safePkgFilename(pkg, version) {
  const safeName = String(pkg).replace(/^@/, '').replace(/[\/\\:@\s]+/g, '__');
  const safeVer = String(version).replace(/[^a-zA-Z0-9._+-]/g, '_');
  return `${safeName}@${safeVer}`;
}

function normalizeSpdxToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^apache[\s-]*2(?:\.0)?/i.test(s) || /^apache software license/i.test(s)) return 'Apache-2.0';
  if (/^mit-cmu$/i.test(s)) return 'MIT-CMU';
  if (/^mit(?:\s+license)?$/i.test(s)) return 'MIT';
  if (/^isc(?:\s+license)?$/i.test(s)) return 'ISC';
  if (/^bsd[\s-]*3/i.test(s) || /3-clause bsd/i.test(s) || /new bsd/i.test(s)) return 'BSD-3-Clause';
  if (/^bsd[\s-]*2/i.test(s) || /2-clause bsd/i.test(s) || /simplified bsd/i.test(s)) return 'BSD-2-Clause';
  if (/^bsd(?:\s+license)?$/i.test(s)) return 'BSD-3-Clause';
  if (/^psf/i.test(s) || /python software foundation/i.test(s)) return 'PSF-2.0';
  if (/^0bsd$/i.test(s)) return '0BSD';
  if (/^unlicense$/i.test(s)) return 'Unlicense';
  if (/^cc0[\s-]*1\.0/i.test(s)) return 'CC0-1.0';
  if (/^zlib$/i.test(s)) return 'Zlib';
  return s;
}

export function isPermissiveSpdx(spdxExpr) {
  if (!spdxExpr || typeof spdxExpr !== 'string') return false;
  const cleaned = spdxExpr.trim();
  if (!cleaned || /UNKNOWN|UNVERIFIED|待核|GPL|AGPL|LGPL|SSPL|PROPRIETARY|SEE LICENSE/i.test(cleaned)) {
    // Allow explicit dual-license OR expressions like "(MIT OR GPL-3.0)" ONLY if one OR branch is strictly permissive
    if (!/\bOR\b/i.test(cleaned)) return false;
  }
  const stripped = cleaned.replace(/[()]/g, ' ').trim();
  if (/\bOR\b/.test(stripped)) {
    return stripped.split(/\s+OR\s+/).some((branch) => isPermissiveSpdx(branch));
  }
  if (/\bAND\b/.test(stripped)) {
    return stripped.split(/\s+AND\s+/).every((branch) => isPermissiveSpdx(branch));
  }
  const norm = normalizeSpdxToken(stripped);
  return PERMISSIVE_SPDX.has(norm);
}

function inferSpdxFromLicenseText(text) {
  const t = text || '';
  if (/Apache License\s+Version 2\.0/i.test(t)) return 'Apache-2.0';
  if (/Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(t)) return 'MIT';
  if (/Permission to use, copy, modify, and(?:\/or)? distribute this software for any purpose with or without fee/i.test(t)) return 'ISC';
  if (/Redistribution and use in source and binary forms/i.test(t)) {
    if (/Neither the name of/i.test(t) || /endorse or promote products/i.test(t)) return 'BSD-3-Clause';
    return 'BSD-2-Clause';
  }
  if (/This is free and unencumbered software released into the public domain/i.test(t)) return 'Unlicense';
  if (/Creative Commons.*CC0 1\.0/i.test(t)) return 'CC0-1.0';
  return '';
}

function isLinuxElf(buf) {
  return buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
}

function scanForbiddenBinaries(rootDir, errors) {
  if (!fs.existsSync(rootDir)) return;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      scanForbiddenBinaries(full, errors);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (FORBIDDEN_EXTS.has(ext)) {
        errors.push(`Forbidden non-Linux binary detected: ${full}`);
      } else if (ext === '.node' || ext === '.so') {
        const fd = fs.openSync(full, 'r');
        const head = Buffer.alloc(4);
        fs.readSync(fd, head, 0, 4, 0);
        fs.closeSync(fd);
        if (!isLinuxElf(head)) {
          errors.push(`Non-ELF native addon detected (likely macOS/Windows build): ${full}`);
        }
      }
    }
  }
}

function findLicenseAndNoticeFiles(pkgDir) {
  const entries = fs.readdirSync(pkgDir, { withFileTypes: true }).filter((e) => e.isFile());
  const licenseFile =
    entries.find((e) => /^license(\.(txt|md|rst))?$/i.test(e.name)) ||
    entries.find((e) => /^(licence|copying|unlicense)(\.(txt|md|rst))?$/i.test(e.name)) ||
    entries.find((e) => /^license[-_]/i.test(e.name));
  const noticeFile = entries.find((e) => /^notice(\.(txt|md|rst))?$/i.test(e.name));
  return {
    licensePath: licenseFile ? path.join(pkgDir, licenseFile.name) : null,
    noticePath: noticeFile ? path.join(pkgDir, noticeFile.name) : null,
  };
}

function walkNodeModules(nmDir, out = []) {
  if (!fs.existsSync(nmDir)) return out;
  for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (entry.name === '.bin' || entry.name.startsWith('.')) continue;
    const full = path.join(nmDir, entry.name);
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('@')) {
      for (const scoped of fs.readdirSync(full, { withFileTypes: true })) {
        if (!scoped.isDirectory()) continue;
        const pkgDir = path.join(full, scoped.name);
        if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
          out.push(pkgDir);
          walkNodeModules(path.join(pkgDir, 'node_modules'), out);
        }
      }
    } else if (fs.existsSync(path.join(full, 'package.json'))) {
      out.push(full);
      walkNodeModules(path.join(full, 'node_modules'), out);
    }
  }
  return out;
}

function vendorNpmDeps(pkgDir, npmSpecs, depsLicDir, serviceId, serviceName, records) {
  const vendorNm = path.join(pkgDir, 'vendor', 'node_modules');
  fs.rmSync(vendorNm, { recursive: true, force: true });
  if (!npmSpecs || npmSpecs.length === 0) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-npm-vendor-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'ssp-vendor-stage', private: true, version: '1.0.0' }, null, 2)
    );
    execFileSync(
      'npm',
      [
        'install',
        '--omit=dev',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        '--os=linux',
        ...npmSpecs,
      ],
      { cwd: tmpDir, stdio: 'pipe', encoding: 'utf8' }
    );
    const stagedNm = path.join(tmpDir, 'node_modules');
    fs.mkdirSync(path.dirname(vendorNm), { recursive: true });
    fs.cpSync(stagedNm, vendorNm, { recursive: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const binErrors = [];
  scanForbiddenBinaries(vendorNm, binErrors);
  if (binErrors.length > 0) {
    throw new Error(`npm vendor binary compliance failed:\n${binErrors.join('\n')}`);
  }

  const pkgDirs = walkNodeModules(vendorNm);
  const seen = new Set();
  for (const dir of pkgDirs) {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const name = pkgJson.name;
    const version = pkgJson.version;
    const key = `npm:${name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const { licensePath, noticePath } = findLicenseAndNoticeFiles(dir);
    if (!licensePath) {
      throw new Error(`STRICT COMPLIANCE FAILURE: npm dependency ${name}@${version} has no LICENSE file in tarball!`);
    }
    const licText = fs.readFileSync(licensePath, 'utf8');
    if (licText.trim().length < 20) {
      throw new Error(`STRICT COMPLIANCE FAILURE: npm dependency ${name}@${version} LICENSE file is empty/trivial!`);
    }

    let rawSpdx = typeof pkgJson.license === 'string'
      ? pkgJson.license
      : (pkgJson.license?.type || '');
    if (!rawSpdx || /SEE LICENSE/i.test(rawSpdx)) {
      rawSpdx = inferSpdxFromLicenseText(licText);
    }
    const spdx = normalizeSpdxToken(rawSpdx) || rawSpdx;
    if (!isPermissiveSpdx(spdx)) {
      throw new Error(`STRICT COMPLIANCE FAILURE: npm dependency ${name}@${version} has non-permissive or unverified license: ${spdx || 'UNKNOWN'}`);
    }

    const base = safePkgFilename(name, version);
    const dstLicName = `${base}-LICENSE`;
    const dstLicAbs = path.join(depsLicDir, dstLicName);
    fs.copyFileSync(licensePath, dstLicAbs);

    let noticeRel = null;
    if (noticePath) {
      const dstNoticeName = `${base}-NOTICE`;
      fs.copyFileSync(noticePath, path.join(depsLicDir, dstNoticeName));
      noticeRel = `licenses/deps/${dstNoticeName}`;
    }

    records.push({
      service_id: serviceId,
      service_name: serviceName,
      ecosystem: 'npm',
      pkg: name,
      version,
      spdx,
      license_rel_path: `licenses/deps/${dstLicName}`,
      notice_rel_path: noticeRel,
      status: 'GREEN_PERMISSIVE',
    });
  }
}

function vendorPypiDeps(pkgDir, pypiSpecs, depsLicDir, serviceId, serviceName, records) {
  const wheelsRoot = path.join(pkgDir, 'vendor', 'wheels');
  fs.rmSync(wheelsRoot, { recursive: true, force: true });
  if (!pypiSpecs || pypiSpecs.length === 0) return;

  const x64Dir = path.join(wheelsRoot, 'linux_x86_64');
  const arm64Dir = path.join(wheelsRoot, 'linux_aarch64');
  const commonDir = path.join(wheelsRoot, 'common');
  fs.mkdirSync(x64Dir, { recursive: true });
  fs.mkdirSync(arm64Dir, { recursive: true });
  fs.mkdirSync(commonDir, { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-pypi-vendor-'));
  try {
    const tmpX64 = path.join(tmpDir, 'x64');
    const tmpArm64 = path.join(tmpDir, 'arm64');
    fs.mkdirSync(tmpX64, { recursive: true });
    fs.mkdirSync(tmpArm64, { recursive: true });

    const pipDownload = (dest, platforms) => {
      const args = [
        '-m', 'pip', 'download',
        '--only-binary=:all:',
        '--python-version', '3.11',
        '--implementation', 'cp',
        '--abi', 'cp311',
        '-d', dest,
      ];
      for (const p of platforms) args.push('--platform', p);
      args.push(...pypiSpecs);
      execFileSync('python3', args, { stdio: 'pipe', encoding: 'utf8' });
    };

    pipDownload(tmpX64, ['manylinux_2_28_x86_64', 'manylinux_2_17_x86_64', 'manylinux2014_x86_64', 'linux_x86_64']);
    pipDownload(tmpArm64, ['manylinux_2_28_aarch64', 'manylinux_2_17_aarch64', 'manylinux2014_aarch64', 'linux_aarch64']);

    for (const f of fs.readdirSync(tmpX64)) {
      if (!f.endsWith('.whl')) continue;
      if (f.endsWith('-none-any.whl')) {
        fs.copyFileSync(path.join(tmpX64, f), path.join(commonDir, f));
      } else {
        fs.copyFileSync(path.join(tmpX64, f), path.join(x64Dir, f));
      }
    }
    for (const f of fs.readdirSync(tmpArm64)) {
      if (!f.endsWith('.whl')) continue;
      if (f.endsWith('-none-any.whl')) {
        if (!fs.existsSync(path.join(commonDir, f))) {
          fs.copyFileSync(path.join(tmpArm64, f), path.join(commonDir, f));
        }
      } else {
        fs.copyFileSync(path.join(tmpArm64, f), path.join(arm64Dir, f));
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Extract metadata & verbatim LICENSE/NOTICE from every wheel using Python's built-in zipfile
  const pyInspector = `
import json, os, re, sys, zipfile

wheels_root, deps_lic_dir = sys.argv[1], sys.argv[2]
results = []
seen = set()

for sub in ('common', 'linux_x86_64', 'linux_aarch64'):
    d = os.path.join(wheels_root, sub)
    if not os.path.isdir(d):
        continue
    for fname in sorted(os.listdir(d)):
        if not fname.endswith('.whl'):
            continue
        wpath = os.path.join(d, fname)
        with zipfile.ZipFile(wpath, 'r') as zf:
            names = zf.namelist()
            for n in names:
                low = n.lower()
                if low.endswith(('.dylib', '.dll', '.exe')):
                    raise RuntimeError(f"Forbidden binary {n} inside wheel {fname}")
            meta_name = next((n for n in names if n.endswith('.dist-info/METADATA')), None)
            if not meta_name:
                raise RuntimeError(f"Wheel missing .dist-info/METADATA: {fname}")
            meta_text = zf.read(meta_name).decode('utf-8', errors='replace')
            name_m = re.search(r'^Name:\\s*(.+)$', meta_text, re.M)
            ver_m = re.search(r'^Version:\\s*(.+)$', meta_text, re.M)
            pkg_name = name_m.group(1).strip() if name_m else fname.split('-')[0]
            pkg_ver = ver_m.group(1).strip() if ver_m else '0.0.0'
            key = f"{pkg_name.lower()}@{pkg_ver}"
            if key in seen:
                continue
            seen.add(key)

            lic_expr_m = re.search(r'^License-Expression:\\s*(.+)$', meta_text, re.M)
            lic_m = re.search(r'^License:\\s*(.+)$', meta_text, re.M)
            classifiers = re.findall(r'^Classifier:\\s*License :: (.+)$', meta_text, re.M)

            dist_prefix = meta_name.rsplit('/', 1)[0] + '/'
            lic_entries = [
                n for n in names
                if n.startswith(dist_prefix) and not n.endswith('/') and (
                    re.search(r'(^|/)(license|licence|copying|unlicense)', n[len(dist_prefix):], re.I)
                    or '/licenses/' in n.lower()
                )
            ]
            notice_entries = [
                n for n in names
                if n.startswith(dist_prefix) and not n.endswith('/') and re.search(r'(^|/)notice', n[len(dist_prefix):], re.I)
            ]
            if not lic_entries:
                raise RuntimeError(f"STRICT COMPLIANCE FAILURE: PyPI wheel {pkg_name}@{pkg_ver} has no LICENSE file in .dist-info!")
            lic_bytes = b'\\n\\n---\\n\\n'.join(zf.read(e) for e in sorted(lic_entries))
            safe_name = re.sub(r'[^a-zA-Z0-9._-]+', '_', pkg_name)
            safe_ver = re.sub(r'[^a-zA-Z0-9._+-]+', '_', pkg_ver)
            safe = f"{safe_name}@{safe_ver}"
            dst_lic = f"{safe}-LICENSE"
            with open(os.path.join(deps_lic_dir, dst_lic), 'wb') as out:
                out.write(lic_bytes)
            dst_notice = None
            if notice_entries:
                dst_notice = f"{safe}-NOTICE"
                notice_bytes = b'\\n\\n---\\n\\n'.join(zf.read(e) for e in sorted(notice_entries))
                with open(os.path.join(deps_lic_dir, dst_notice), 'wb') as out:
                    out.write(notice_bytes)

            results.append({
                "pkg": pkg_name,
                "version": pkg_ver,
                "license_expression": lic_expr_m.group(1).strip() if lic_expr_m else "",
                "license_field": lic_m.group(1).strip() if lic_m else "",
                "classifiers": classifiers,
                "dst_lic": dst_lic,
                "dst_notice": dst_notice,
                "lic_preview": lic_bytes[:1500].decode('utf-8', errors='replace'),
            })
print(json.dumps(results))
`;
  const rawOut = execFileSync('python3', ['-c', pyInspector, wheelsRoot, depsLicDir], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  const wheelInfos = JSON.parse(rawOut);
  for (const w of wheelInfos) {
    let candidateSpdx = w.license_expression || w.license_field;
    if (!candidateSpdx || candidateSpdx === 'UNKNOWN' || candidateSpdx.length > 80) {
      // Try classifiers
      for (const c of w.classifiers) {
        if (/Apache/i.test(c)) candidateSpdx = 'Apache-2.0';
        else if (/MIT/i.test(c)) candidateSpdx = 'MIT';
        else if (/BSD/i.test(c)) candidateSpdx = 'BSD-3-Clause';
        else if (/ISC/i.test(c)) candidateSpdx = 'ISC';
        else if (/Python Software Foundation/i.test(c)) candidateSpdx = 'PSF-2.0';
      }
    }
    if (!isPermissiveSpdx(candidateSpdx)) {
      const inferred = inferSpdxFromLicenseText(w.lic_preview);
      if (inferred) candidateSpdx = inferred;
    }
    const spdx = normalizeSpdxToken(candidateSpdx) || candidateSpdx;
    if (!isPermissiveSpdx(spdx)) {
      throw new Error(`STRICT COMPLIANCE FAILURE: PyPI wheel ${w.pkg}@${w.version} license not permissive/verified: ${spdx || 'UNKNOWN'}`);
    }
    records.push({
      service_id: serviceId,
      service_name: serviceName,
      ecosystem: 'PyPI',
      pkg: w.pkg,
      version: w.version,
      spdx,
      license_rel_path: `licenses/deps/${w.dst_lic}`,
      notice_rel_path: w.dst_notice ? `licenses/deps/${w.dst_notice}` : null,
      status: 'GREEN_PERMISSIVE',
    });
  }
}

function vendorBundledComponents(bundledSpecs, depsLicDir, serviceId, serviceName, records) {
  if (!bundledSpecs || bundledSpecs.length === 0) return;
  for (const b of bundledSpecs) {
    if (!b.pkg || !b.version || !b.spdx || !b.license_src_path) {
      throw new Error(`Invalid bundled component spec: ${JSON.stringify(b)}`);
    }
    if (!fs.existsSync(b.license_src_path)) {
      throw new Error(`Bundled component license source not found: ${b.license_src_path}`);
    }
    const spdx = normalizeSpdxToken(b.spdx) || b.spdx;
    if (!isPermissiveSpdx(spdx)) {
      throw new Error(`STRICT COMPLIANCE FAILURE: bundled component ${b.pkg}@${b.version} has non-permissive license: ${spdx}`);
    }
    const base = safePkgFilename(b.pkg, b.version);
    const dstLicName = `${base}-LICENSE`;
    fs.copyFileSync(b.license_src_path, path.join(depsLicDir, dstLicName));
    let noticeRel = null;
    if (b.notice_src_path && fs.existsSync(b.notice_src_path)) {
      const dstNoticeName = `${base}-NOTICE`;
      fs.copyFileSync(b.notice_src_path, path.join(depsLicDir, dstNoticeName));
      noticeRel = `licenses/deps/${dstNoticeName}`;
    }
    records.push({
      service_id: serviceId,
      service_name: serviceName,
      ecosystem: 'bundled',
      pkg: b.pkg,
      version: b.version,
      spdx,
      license_rel_path: `licenses/deps/${dstLicName}`,
      notice_rel_path: noticeRel,
      status: 'GREEN_PERMISSIVE',
    });
  }
}

function parseListArg(raw) {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) return JSON.parse(trimmed);
  return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
}

function runCli() {
  const argv = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k.startsWith('--')) {
      args[k.slice(2)] = argv[++i];
    }
  }
  if (!args['pkg-dir']) {
    console.error('Usage: node vendor_deps.mjs --pkg-dir <path> [--own-license <file>] [--own-spdx <SPDX>] [--npm-deps <json|csv>] [--pypi-deps <json|csv>] [--bundled <json>]');
    process.exit(2);
  }
  const pkgDir = path.resolve(args['pkg-dir']);
  const manifestPath = path.join(pkgDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in ${pkgDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const serviceId = manifest.service_id;
  const serviceName = manifest.service_name;

  const licensesDir = path.join(pkgDir, 'licenses');
  const depsLicDir = path.join(licensesDir, 'deps');
  fs.rmSync(depsLicDir, { recursive: true, force: true });
  fs.mkdirSync(depsLicDir, { recursive: true });

  // Copy own license if specified
  const ownLicDst = path.join(licensesDir, 'LICENSE');
  if (args['own-license']) {
    if (!fs.existsSync(args['own-license'])) {
      throw new Error(`Own license file not found: ${args['own-license']}`);
    }
    fs.copyFileSync(args['own-license'], ownLicDst);
  }
  if (!fs.existsSync(ownLicDst) || fs.readFileSync(ownLicDst, 'utf8').trim().length < 20) {
    throw new Error(`Package own license missing or empty at ${ownLicDst}`);
  }
  const ownSpdx = normalizeSpdxToken(args['own-spdx'] || manifest.licensing?.own_spdx || '');
  if (!isPermissiveSpdx(ownSpdx)) {
    throw new Error(`Package own SPDX license is not permissive: ${ownSpdx}`);
  }

  const npmSpecs = parseListArg(args['npm-deps']);
  const pypiSpecs = parseListArg(args['pypi-deps']);
  const bundledSpecs = args['bundled'] ? JSON.parse(args['bundled']) : [];

  const records = [];
  vendorBundledComponents(bundledSpecs, depsLicDir, serviceId, serviceName, records);
  vendorNpmDeps(pkgDir, npmSpecs, depsLicDir, serviceId, serviceName, records);
  vendorPypiDeps(pkgDir, pypiSpecs, depsLicDir, serviceId, serviceName, records);

  // Final strict audit on emitted records
  for (const r of records) {
    if (r.status !== 'GREEN_PERMISSIVE') {
      throw new Error(`Non-green status in manifest: ${JSON.stringify(r)}`);
    }
    const absLic = path.join(pkgDir, r.license_rel_path);
    if (!fs.existsSync(absLic) || fs.statSync(absLic).size === 0) {
      throw new Error(`Missing or empty license file on disk: ${r.license_rel_path}`);
    }
  }

  const manifestOutPath = path.join(licensesDir, 'recursive_deps_manifest.json');
  fs.writeFileSync(manifestOutPath, JSON.stringify(records, null, 2) + '\n', 'utf8');

  const noticesLines = [
    `SSP Enterprise Capability Third-Party Notices`,
    `Service ID: ${serviceId}`,
    `Service Name: ${serviceName}`,
    `Package Own License: ${ownSpdx} (licenses/LICENSE)`,
    `Total Audited Components: ${records.length} (0 unverified)`,
    `Compliance Status: GREEN_PERMISSIVE`,
    ``,
    `================================================================================`,
    `Audited Components & Bundled / Transitive Dependencies`,
    `================================================================================`,
  ];
  for (const r of records) {
    noticesLines.push(
      `- [${r.ecosystem}] ${r.pkg}@${r.version} | SPDX: ${r.spdx} | License: ${r.license_rel_path}${r.notice_rel_path ? ` | Notice: ${r.notice_rel_path}` : ''} | Status: ${r.status}`
    );
  }
  noticesLines.push('');
  fs.writeFileSync(path.join(licensesDir, 'THIRD_PARTY_NOTICES.txt'), noticesLines.join('\n'), 'utf8');

  console.log(JSON.stringify({
    ok: true,
    service_id: serviceId,
    own_spdx: ownSpdx,
    total_components: records.length,
    unverified_count: 0,
    manifest_path: manifestOutPath,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`[vendor_deps] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
