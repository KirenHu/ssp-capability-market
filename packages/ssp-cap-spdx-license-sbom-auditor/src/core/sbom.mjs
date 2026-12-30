/**
 * SPDX 2.3 JSON SBOM & THIRD_PARTY_NOTICES.md generator with strict workspace path guard.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveSandboxedPath } from "../lib/sandbox.mjs";

export function safeResolveWithin(rootDir, relPath) {
  return resolveSandboxedPath(rootDir, relPath, { mustExist: false, allowRoot: false });
}

function makeSpdxId(prefix, idx, name) {
  const clean = String(name).replace(/[^A-Za-z0-9.-]/g, "-");
  return `SPDXRef-${prefix}-${idx}-${clean}`;
}

export function buildSpdx23Json(auditResult) {
  const docId = crypto
    .createHash("sha256")
    .update(`${auditResult.rootName}@${auditResult.rootVersion}:${auditResult.totalPackages}`)
    .digest("hex")
    .slice(0, 16);

  const rootSpdxId = "SPDXRef-RootPackage";
  const packages = [
    {
      name: auditResult.rootName || "workspace",
      SPDXID: rootSpdxId,
      versionInfo: auditResult.rootVersion || "0.0.0",
      downloadLocation: "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: auditResult.rootLicense || "NOASSERTION",
      licenseDeclared: auditResult.rootLicense || "NOASSERTION",
      copyrightText: "NOASSERTION",
    },
  ];

  const relationships = [
    {
      spdxElementId: "SPDXRef-DOCUMENT",
      relationshipType: "DESCRIBES",
      relatedSpdxElement: rootSpdxId,
    },
  ];

  auditResult.packages.forEach((pkg, idx) => {
    const spdxId = makeSpdxId(pkg.ecosystem, idx + 1, pkg.name);
    packages.push({
      name: pkg.name,
      SPDXID: spdxId,
      versionInfo: pkg.version || "0.0.0",
      downloadLocation: "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: pkg.evaluation?.concluded || pkg.licenseDeclared || "NOASSERTION",
      licenseDeclared: pkg.licenseDeclared || "NOASSERTION",
      copyrightText: pkg.copyright || "NOASSERTION",
      externalRefs: [
        {
          referenceCategory: "PACKAGE-MANAGER",
          referenceType: "purl",
          referenceLocator: pkg.purl,
        },
      ],
    });
    relationships.push({
      spdxElementId: rootSpdxId,
      relationshipType: pkg.scope === "dev" ? "DEV_DEPENDENCY_OF" : "DEPENDS_ON",
      relatedSpdxElement: spdxId,
    });
  });

  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${auditResult.rootName || "workspace"}-sbom`,
    documentNamespace: `https://spdx.org/spdxdocs/${encodeURIComponent(auditResult.rootName || "workspace")}-${docId}`,
    creationInfo: {
      created: auditResult.timestamp || new Date().toISOString(),
      creators: ["Tool: ssp-cap-spdx-license-sbom-auditor-1.0.0"],
    },
    packages,
    relationships,
  };
}

export function buildThirdPartyNotices(auditResult) {
  const lines = [
    `# Third-Party Software Notices (${auditResult.rootName || "workspace"})`,
    "",
    `Generated deterministically by **ssp-cap-spdx-license-sbom-auditor** on ${auditResult.timestamp || new Date().toISOString()} using policy \`${auditResult.policy}\`.`,
    "",
    `Total packages inventoried: **${auditResult.totalPackages}** (${auditResult.violationsCount} policy violations, ${auditResult.conflicts.length} cross-license conflicts).`,
    "",
    "---",
    "",
  ];

  const grouped = new Map();
  for (const pkg of auditResult.packages) {
    const lic = pkg.evaluation?.concluded || pkg.licenseDeclared || "NOASSERTION";
    if (!grouped.has(lic)) grouped.set(lic, []);
    grouped.get(lic).push(pkg);
  }

  for (const [lic, pkgs] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${lic} (${pkgs.length})`);
    lines.push("");
    for (const p of pkgs.sort((a, b) => a.name.localeCompare(b.name))) {
      const note = p.copyright ? ` — ${p.copyright}` : "";
      lines.push(`- \`${p.name}@${p.version}\` (${p.ecosystem}, ${p.scope})${note}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function writeDeliverables({
  rootDir,
  auditResult,
  sbomFile = "sbom.spdx.json",
  noticesFile = "THIRD_PARTY_NOTICES.md",
  dryRun = false,
}) {
  const sbomJson = JSON.stringify(buildSpdx23Json(auditResult), null, 2);
  const noticesMd = buildThirdPartyNotices(auditResult);

  const written = [];
  if (sbomFile) {
    const target = safeResolveWithin(rootDir, sbomFile);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `${sbomJson}\n`, "utf8");
    }
    written.push({ path: path.relative(path.resolve(rootDir), target).replace(/\\/g, "/"), bytes: Buffer.byteLength(sbomJson, "utf8") });
  }
  if (noticesFile) {
    const target = safeResolveWithin(rootDir, noticesFile);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, noticesMd, "utf8");
    }
    written.push({ path: path.relative(path.resolve(rootDir), target).replace(/\\/g, "/"), bytes: Buffer.byteLength(noticesMd, "utf8") });
  }

  return { dryRun, written, sbomPreview: JSON.parse(sbomJson), noticesPreview: noticesMd.slice(0, 1500) };
}
