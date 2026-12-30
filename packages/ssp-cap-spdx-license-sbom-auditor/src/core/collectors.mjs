/**
 * Multi-ecosystem dependency & license collectors (npm, Python PyPI/venv, Rust Cargo).
 * Zero external dependencies.
 */
import fs from "node:fs";
import path from "node:path";
import { extractSpdxFromLegacyValue } from "./spdx.mjs";

function readJsonSafe(filePath, warnings = null) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    if (warnings) {
      warnings.push({
        code: "W_MALFORMED_JSON",
        file: path.basename(filePath),
        message: `Malformed JSON in ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return null;
  }
}

export function inferLicenseFromNoticeFile(pkgDir) {
  const candidates = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "COPYING"];
  for (const fname of candidates) {
    const p = path.join(pkgDir, fname);
    if (!fs.existsSync(p)) continue;
    try {
      const head = fs.readFileSync(p, "utf8").slice(0, 2000);
      const copyrightMatch = head.match(/Copyright\s+(?:\(c\)\s*)?([^\r\n]{4,90})/i);
      const copyright = copyrightMatch ? copyrightMatch[0].trim() : null;
      let inferred = null;
      if (/Permission is hereby granted, free of charge/i.test(head)) inferred = "MIT";
      else if (/Apache License[\s,]+Version 2\.0/i.test(head)) inferred = "Apache-2.0";
      else if (/Permission to use, copy, modify, and\/or distribute this software for any purpose/i.test(head)) inferred = "ISC";
      else if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(head)) inferred = "AGPL-3.0-only";
      else if (/GNU GENERAL PUBLIC LICENSE\s+Version 3/i.test(head)) inferred = "GPL-3.0-only";
      else if (/GNU GENERAL PUBLIC LICENSE\s+Version 2/i.test(head)) inferred = "GPL-2.0-only";
      else if (/GNU LESSER GENERAL PUBLIC LICENSE/i.test(head)) inferred = "LGPL-3.0-only";
      else if (/Mozilla Public License Version 2\.0/i.test(head)) inferred = "MPL-2.0";
      else if (/Redistribution and use in source and binary forms/i.test(head)) inferred = "BSD-3-Clause";
      return { license: inferred, copyright, licenseFile: fname };
    } catch {
      /* ignore */
    }
  }
  return { license: null, copyright: null, licenseFile: null };
}

function buildPurl(ecosystem, name, version) {
  const safeVer = version && version !== "*" ? `@${encodeURIComponent(version)}` : "";
  if (ecosystem === "npm") {
    if (name.startsWith("@") && name.includes("/")) {
      const [scope, pkg] = name.split("/");
      return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(pkg)}${safeVer}`;
    }
    return `pkg:npm/${encodeURIComponent(name)}${safeVer}`;
  }
  return `pkg:${ecosystem}/${encodeURIComponent(name)}${safeVer}`;
}

export function collectNpmPackages(rootDir, warnings = []) {
  const items = new Map();
  const rootPkg = readJsonSafe(path.join(rootDir, "package.json"), warnings);
  const lock = readJsonSafe(path.join(rootDir, "package-lock.json"), warnings);

  const addItem = (name, version, licenseRaw, scope = "prod", source = "package.json", extra = {}) => {
    if (!name) return;
    const key = `npm:${name}@${version || "0.0.0"}`;
    const existing = items.get(key);
    const lic = extractSpdxFromLegacyValue(licenseRaw);
    if (!existing) {
      items.set(key, {
        ecosystem: "npm",
        name,
        version: version || "0.0.0",
        licenseDeclared: lic,
        scope,
        source,
        copyright: extra.copyright || null,
        purl: buildPurl("npm", name, version || "0.0.0"),
      });
    } else if (existing.licenseDeclared === "NOASSERTION" && lic !== "NOASSERTION") {
      existing.licenseDeclared = lic;
      existing.copyright = existing.copyright || extra.copyright || null;
    }
  };

  if (lock?.packages && typeof lock.packages === "object") {
    for (const [pkgPath, meta] of Object.entries(lock.packages)) {
      if (!pkgPath || pkgPath === "") continue;
      const parts = pkgPath.split("node_modules/").filter(Boolean);
      const name = meta.name || parts[parts.length - 1];
      if (!name) continue;
      let lic = meta.license || meta.licenses;
      let copyright = null;
      const nmDir = path.join(rootDir, pkgPath);
      if (!lic && fs.existsSync(nmDir)) {
        const pkgInfo = readJsonSafe(path.join(nmDir, "package.json"));
        lic = pkgInfo?.license || pkgInfo?.licenses;
        const notice = inferLicenseFromNoticeFile(nmDir);
        if (!lic || /^SEE LICENSE IN /i.test(String(lic))) lic = notice.license || lic;
        copyright = notice.copyright;
      }
      addItem(
        name,
        meta.version || "0.0.0",
        lic,
        meta.dev ? "dev" : "prod",
        "package-lock.json",
        { copyright }
      );
    }
  } else if (fs.existsSync(path.join(rootDir, "node_modules"))) {
    const nmRoot = path.join(rootDir, "node_modules");
    try {
      for (const entry of fs.readdirSync(nmRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        if (entry.name.startsWith("@")) {
          const scopeDir = path.join(nmRoot, entry.name);
          for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            const subDir = path.join(scopeDir, sub.name);
            const pj = readJsonSafe(path.join(subDir, "package.json"));
            const notice = inferLicenseFromNoticeFile(subDir);
            let lic = pj?.license || pj?.licenses;
            if (!lic || /^SEE LICENSE IN /i.test(String(lic))) lic = notice.license || lic;
            addItem(pj?.name || `${entry.name}/${sub.name}`, pj?.version || "0.0.0", lic, "prod", "node_modules", { copyright: notice.copyright });
          }
        } else {
          const subDir = path.join(nmRoot, entry.name);
          const pj = readJsonSafe(path.join(subDir, "package.json"));
          const notice = inferLicenseFromNoticeFile(subDir);
          let lic = pj?.license || pj?.licenses;
          if (!lic || /^SEE LICENSE IN /i.test(String(lic))) lic = notice.license || lic;
          addItem(pj?.name || entry.name, pj?.version || "0.0.0", lic, "prod", "node_modules", { copyright: notice.copyright });
        }
      }
    } catch {
      /* ignore */
    }
  }

  // Fallback for undeclared node_modules (direct declared deps from root package.json)
  if (rootPkg) {
    for (const [depName, depVer] of Object.entries(rootPkg.dependencies || {})) {
      const prefix = `npm:${depName}@`;
      if (![...items.keys()].some((k) => k.startsWith(prefix))) {
        addItem(depName, String(depVer).replace(/^[\^~>=<]+/, ""), "NOASSERTION", "prod", "package.json");
      }
    }
    for (const [depName, depVer] of Object.entries(rootPkg.devDependencies || {})) {
      const prefix = `npm:${depName}@`;
      if (![...items.keys()].some((k) => k.startsWith(prefix))) {
        addItem(depName, String(depVer).replace(/^[\^~>=<]+/, ""), "NOASSERTION", "dev", "package.json");
      }
    }
  }

  return {
    rootName: rootPkg?.name || path.basename(rootDir),
    rootVersion: rootPkg?.version || "0.0.0",
    rootLicense: extractSpdxFromLegacyValue(rootPkg?.license || "MIT"),
    packages: [...items.values()],
  };
}

function parseDistInfoMetadata(text) {
  let name = null;
  let version = null;
  let license = null;
  let licenseExpr = null;
  const classifiers = [];

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) break; // Headers end at first blank line (RFC 822 / Core Metadata)
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key === "Name") name = val;
    else if (key === "Version") version = val;
    else if (key === "License-Expression") licenseExpr = val;
    else if (key === "License" && val && val.toUpperCase() !== "UNKNOWN") license = val;
    else if (key === "Classifier" && val.startsWith("License ::")) classifiers.push(val);
  }

  if (!licenseExpr && (!license || license.length > 80)) {
    for (const cls of classifiers) {
      if (/MIT License/i.test(cls)) { license = "MIT"; break; }
      if (/Apache Software License/i.test(cls)) { license = "Apache-2.0"; break; }
      if (/BSD License/i.test(cls)) { license = "BSD-3-Clause"; break; }
      if (/GNU Affero General Public License/i.test(cls)) { license = "AGPL-3.0-only"; break; }
      if (/GNU General Public License v3/i.test(cls)) { license = "GPL-3.0-only"; break; }
      if (/GNU General Public License v2/i.test(cls)) { license = "GPL-2.0-only"; break; }
      if (/GNU Lesser General Public License/i.test(cls)) { license = "LGPL-3.0-only"; break; }
      if (/Mozilla Public License 2\.0/i.test(cls)) { license = "MPL-2.0"; break; }
      if (/Python Software Foundation/i.test(cls)) { license = "PSF-2.0"; break; }
    }
  }

  return {
    name,
    version: version || "0.0.0",
    licenseDeclared: extractSpdxFromLegacyValue(licenseExpr || license || "NOASSERTION"),
  };
}

export function collectPythonPackages(rootDir, warnings = []) {
  const results = [];
  const seen = new Set();
  const venvDirs = [
    path.join(rootDir, ".venv", "Lib", "site-packages"),
    path.join(rootDir, "venv", "Lib", "site-packages"),
    path.join(rootDir, "site-packages"),
  ];
  for (const venvName of [".venv", "venv"]) {
    const libDir = path.join(rootDir, venvName, "lib");
    if (fs.existsSync(libDir)) {
      try {
        for (const pyVer of fs.readdirSync(libDir)) {
          venvDirs.push(path.join(libDir, pyVer, "site-packages"));
        }
      } catch {
        /* ignore */
      }
    }
  }

  for (const spDir of venvDirs) {
    if (!fs.existsSync(spDir)) continue;
    try {
      for (const entry of fs.readdirSync(spDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
        const metaPath = path.join(spDir, entry.name, "METADATA");
        if (!fs.existsSync(metaPath)) continue;
        const parsed = parseDistInfoMetadata(fs.readFileSync(metaPath, "utf8"));
        if (!parsed.name) continue;
        const key = `${parsed.name.toLowerCase()}@${parsed.version}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          ecosystem: "pypi",
          name: parsed.name,
          version: parsed.version,
          licenseDeclared: parsed.licenseDeclared,
          scope: "prod",
          source: "dist-info/METADATA",
          copyright: null,
          purl: buildPurl("pypi", parsed.name, parsed.version),
        });
      }
    } catch {
      /* ignore */
    }
  }

  // Also parse requirements.txt if present and not already resolved via dist-info
  const reqPath = path.join(rootDir, "requirements.txt");
  if (fs.existsSync(reqPath)) {
    try {
      const lines = fs.readFileSync(reqPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const clean = line.replace(/#.*$/, "").trim();
        if (!clean || clean.startsWith("-")) continue;
        const m = clean.match(/^([A-Za-z0-9._-]+)(?:\[[^\]]+\])?(?:==|>=|<=|~=)?([A-Za-z0-9.*_+-]+)?/);
        if (!m) continue;
        const pkgName = m[1];
        const ver = m[2] || "0.0.0";
        if (!results.some((r) => r.name.toLowerCase() === pkgName.toLowerCase())) {
          results.push({
            ecosystem: "pypi",
            name: pkgName,
            version: ver,
            licenseDeclared: "NOASSERTION",
            scope: "prod",
            source: "requirements.txt",
            copyright: null,
            purl: buildPurl("pypi", pkgName, ver),
          });
        }
      }
    } catch {
      /* ignore */
    }
  }

  const pyprojectPath = path.join(rootDir, "pyproject.toml");
  if (fs.existsSync(pyprojectPath)) {
    try {
      const raw = fs.readFileSync(pyprojectPath, "utf8");
      if (/\[project\]/i.test(raw) && !/=/.test(raw)) {
        warnings.push({ code: "W_MALFORMED_TOML", file: "pyproject.toml", message: "Malformed pyproject.toml: missing key=value assignments" });
      } else {
        const unclosedQuote = raw.split(/\r?\n/).some((l) => {
          const s = l.replace(/#.*$/, "");
          const dq = (s.match(/"/g) || []).length;
          return dq % 2 === 1 && !s.includes('"""');
        });
        if (unclosedQuote) {
          warnings.push({ code: "W_MALFORMED_TOML", file: "pyproject.toml", message: "Malformed pyproject.toml: unterminated string literal" });
        }
        const depsBlock = raw.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
        if (depsBlock) {
          for (const m of depsBlock[1].matchAll(/"([A-Za-z0-9._-]+)(?:\[[^\]]+\])?(?:[><=!~]+([A-Za-z0-9.*_+-]+))?"/g)) {
            const pkgName = m[1];
            const ver = m[2] || "0.0.0";
            if (!results.some((r) => r.name.toLowerCase() === pkgName.toLowerCase())) {
              results.push({
                ecosystem: "pypi",
                name: pkgName,
                version: ver,
                licenseDeclared: "NOASSERTION",
                scope: "prod",
                source: "pyproject.toml",
                copyright: null,
                purl: buildPurl("pypi", pkgName, ver),
              });
            }
          }
        }
      }
    } catch (err) {
      warnings.push({ code: "W_MALFORMED_TOML", file: "pyproject.toml", message: String(err) });
    }
  }

  return results;
}

export function collectCargoPackages(rootDir, warnings = []) {
  const lockPath = path.join(rootDir, "Cargo.lock");
  const results = [];
  if (!fs.existsSync(lockPath)) {
    const cargoTomlPath = path.join(rootDir, "Cargo.toml");
    if (fs.existsSync(cargoTomlPath)) {
      try {
        const raw = fs.readFileSync(cargoTomlPath, "utf8");
        const depSec = raw.match(/\[dependencies\]([\s\S]*?)(?:\n\[|$)/);
        if (depSec) {
          for (const line of depSec[1].split(/\r?\n/)) {
            const clean = line.replace(/#.*$/, "").trim();
            if (!clean) continue;
            const m = clean.match(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/);
            if (m) {
              const name = m[1];
              const version = m[2] || m[3] || "0.0.0";
              results.push({
                ecosystem: "cargo",
                name,
                version,
                licenseDeclared: "NOASSERTION",
                scope: "prod",
                source: "Cargo.toml",
                copyright: null,
                purl: buildPurl("cargo", name, version),
              });
            }
          }
        }
      } catch (err) {
        warnings.push({ code: "W_MALFORMED_TOML", file: "Cargo.toml", message: String(err) });
      }
    }
    return results;
  }
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const blocks = raw.split(/\[\[package\]\]/);
    for (const blk of blocks.slice(1)) {
      const nameM = blk.match(/^name\s*=\s*"([^"]+)"/m);
      const verM = blk.match(/^version\s*=\s*"([^"]+)"/m);
      const licM = blk.match(/^license\s*=\s*"([^"]+)"/m);
      if (!nameM) continue;
      const name = nameM[1];
      const version = verM ? verM[1] : "0.0.0";
      results.push({
        ecosystem: "cargo",
        name,
        version,
        licenseDeclared: licM ? extractSpdxFromLegacyValue(licM[1]) : "NOASSERTION",
        scope: "prod",
        source: "Cargo.lock",
        copyright: null,
        purl: buildPurl("cargo", name, version),
      });
    }
  } catch {
    /* ignore */
  }
  return results;
}

export function collectAllDependencies(rootDir) {
  const warnings = [];
  const npm = collectNpmPackages(rootDir, warnings);
  const pypi = collectPythonPackages(rootDir, warnings);
  const cargo = collectCargoPackages(rootDir, warnings);
  return {
    rootName: npm.rootName,
    rootVersion: npm.rootVersion,
    rootLicense: npm.rootLicense,
    packages: [...npm.packages, ...pypi, ...cargo],
    warnings,
  };
}
