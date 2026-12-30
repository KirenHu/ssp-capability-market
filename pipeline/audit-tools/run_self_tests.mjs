#!/usr/bin/env node
/**
 * Comprehensive Self-Test Suite for `audit_package.mjs`
 * Tests all 4 SSP Hard Redlines across live npm packages, PyPI dependencies, PEP 723 scripts,
 * bare Python imports, system CLI binaries, DSH/Cordis host coupling, macOS/Windows binaries,
 * `--tgz`, `--dir`, `--batch`, and `--verify-dep-licenses`.
 *
 * Writes full test results to `audit-tools/self_test_results.json`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractDepsFromToml } from './lib/semver.mjs';
import { classifyPyPILicense, fingerprintLicenseText } from './lib/license.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUDIT_CLI = path.join(__dirname, 'audit_package.mjs');
const FIXTURE_ROOT = path.join(__dirname, '.cache', 'self-test-fixtures');
const RESULTS_OUT = path.join(__dirname, 'self_test_results.json');

const MIT_LICENSE_TEXT = `MIT License

Copyright (c) 2026 Example Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
`;

async function createFixtures() {
  await fs.rm(FIXTURE_ROOT, { recursive: true, force: true });
  await fs.mkdir(FIXTURE_ROOT, { recursive: true });

  // Fixture A: Transitive NPM GPL-3.0 + Missing-License Dependency packaged as a .tgz tarball
  const fixADir = path.join(FIXTURE_ROOT, 'fix-a-npm-transitive-gpl', 'package');
  await fs.mkdir(fixADir, { recursive: true });
  await fs.writeFile(
    path.join(fixADir, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-mit-with-transitive-gpl',
        version: '1.0.0',
        license: 'MIT',
        dependencies: {
          pathe: '^2.0.3',
          '@knowvah/plantuml-themes-gpl': '0.9.1',
          'gpl-3.0': '1.0.1'
        }
      },
      null,
      2
    )
  );
  await fs.writeFile(path.join(fixADir, 'LICENSE'), MIT_LICENSE_TEXT);
  await fs.writeFile(
    path.join(fixADir, 'index.mjs'),
    `export function convertDiagram(src) {\n  return src.trim().toUpperCase();\n}\n`
  );
  const fixATgz = path.join(FIXTURE_ROOT, 'fixture-mit-with-transitive-gpl-1.0.0.tgz');
  await execFileAsync('tar', ['-czf', fixATgz, '-C', path.dirname(fixADir), 'package']);

  // Fixture B: Python PyMuPDF in requirements.txt & pyproject.toml + openpyxl (clean dual-arch check)
  const fixBDir = path.join(FIXTURE_ROOT, 'fix-b-python-pymupdf-manifest');
  await fs.mkdir(fixBDir, { recursive: true });
  await fs.writeFile(
    path.join(fixBDir, 'package.json'),
    JSON.stringify({ name: 'fixture-python-manifest-pymupdf', version: '1.0.0', license: 'Apache-2.0' }, null, 2)
  );
  await fs.writeFile(
    path.join(fixBDir, 'LICENSE'),
    'Apache License, Version 2.0\nhttp://www.apache.org/licenses/LICENSE-2.0\n'
  );
  await fs.writeFile(path.join(fixBDir, 'requirements.txt'), 'openpyxl>=3.1.0\npymupdf>=1.24.0\n');
  await fs.writeFile(
    path.join(fixBDir, 'pyproject.toml'),
    `[project]\nname = "doc-processor"\nversion = "0.1.0"\ndependencies = [\n  "openpyxl>=3.1.0",\n  "PyMuPDF>=1.24.0"\n]\n`
  );
  await fs.writeFile(
    path.join(fixBDir, 'processor.py'),
    `import json\nimport openpyxl\n\ndef run(path):\n    wb = openpyxl.load_workbook(path)\n    return wb.sheetnames\n`
  );

  // Fixture C: Stealth Python PEP 723 `# /// script` + bare `import fitz` + SKILL.md `uv run --with` & `pip install`
  const fixCDir = path.join(FIXTURE_ROOT, 'fix-c-stealth-pep723-and-fitz');
  await fs.mkdir(path.join(fixCDir, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(fixCDir, 'LICENSE'), MIT_LICENSE_TEXT);
  await fs.writeFile(
    path.join(fixCDir, 'package.json'),
    JSON.stringify({ name: 'fixture-stealth-fitz-skill', version: '1.0.0', license: 'MIT' }, null, 2)
  );
  await fs.writeFile(
    path.join(fixCDir, 'scripts', 'parse_pdf.py'),
    `# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "openpyxl",
# ]
# ///
import sys
import fitz

def extract_text(pdf_path: str) -> str:
    doc = fitz.open(pdf_path)
    return "\\n".join(page.get_text() for page in doc)
`
  );
  await fs.writeFile(
    path.join(fixCDir, 'SKILL.md'),
    `# PDF Extraction Skill

Run extraction with uv or pip:

\`\`\`bash
pip install pypandoc
uv run --with pymupdf python scripts/parse_pdf.py input.pdf
\`\`\`
`
  );

  // Fixture D: Invoked GPL/AGPL System Binaries (`gs`, `pdftotext`, `pandoc`) & macOS `osascript`
  const fixDDir = path.join(FIXTURE_ROOT, 'fix-d-system-cli-gpl-osascript');
  await fs.mkdir(fixDDir, { recursive: true });
  await fs.writeFile(path.join(fixDDir, 'LICENSE'), MIT_LICENSE_TEXT);
  await fs.writeFile(
    path.join(fixDDir, 'package.json'),
    JSON.stringify({ name: 'fixture-system-cli-traps', version: '1.0.0', license: 'MIT' }, null, 2)
  );
  await fs.writeFile(
    path.join(fixDDir, 'convert.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
pdftotext "$1" /tmp/out.txt
gs -sDEVICE=pdfwrite -dNOPAUSE -dBATCH -sOutputFile="$2" "$1"
pandoc /tmp/out.txt -o "$3"
osascript -e 'display notification "Done"'
`
  );

  return { fixATgz, fixBDir, fixCDir, fixDDir };
}

async function runCliJson(args) {
  const { stdout } = await execFileAsync(process.execPath, [AUDIT_CLI, ...args], {
    maxBuffer: 32 * 1024 * 1024
  });
  return JSON.parse(stdout);
}

async function main() {
  const fixtures = await createFixtures();
  const assertions = [];
  const assertCheck = (caseId, description, condition, actualValue = null) => {
    assertions.push({
      caseId,
      description,
      passed: Boolean(condition),
      actual: condition ? undefined : actualValue
    });
    if (!condition) {
      console.error(`[FAIL] ${caseId}: ${description}`, actualValue ?? '');
    } else {
      console.log(`[PASS] ${caseId}: ${description}`);
    }
  };

  // 1. Clean permissive npm package WITH transitive dependencies & 100% verified tarball LICENSE files
  const case1 = await runCliJson(['--npm', 'fast-xml-parser@5.3.5', '--verify-dep-licenses']);
  assertCheck('case1_clean_permissive', 'overallPass is true', case1.verdict.overallPass === true, case1.verdict);
  assertCheck(
    'case1_clean_permissive',
    'Redline 1 status is PASS_PERMISSIVE with verified dependency license files and 0 pending/unverified',
    case1.verdict.redline1_license.status === 'PASS_PERMISSIVE' &&
      Array.isArray(case1.verdict.redline1_license.unverifiedDepLicenseFiles) &&
      case1.verdict.redline1_license.unverifiedDepLicenseFiles.length === 0 &&
      case1.verdict.redline1_license.totalNpmDepsAudited >= 1,
    case1.verdict.redline1_license
  );

  // 2. DSH Host-Coupled official package (@deepseek-ai/dsh-session)
  const case2 = await runCliJson(['--npm', '@deepseek-ai/dsh-session@0.4.0-rc.1', '--verify-dep-licenses']);
  assertCheck(
    'case2_dsh_host_coupled',
    'overallPass is false and R2_HOST_COUPLED is triggered',
    case2.verdict.overallPass === false &&
      case2.verdict.failedRedlines.includes('R2_HOST_COUPLED') &&
      case2.verdict.redline2_standalone.hasDshCordisCoupling === true &&
      case2.verdict.redline2_standalone.couplingClassification === 'DEEP_HOST_COUPLED',
    case2.verdict
  );

  // 3. macOS / Windows GUI-bound DSH plugin (dsh-plugin-appshot)
  const case3 = await runCliJson(['--npm', 'dsh-plugin-appshot@0.4.2']);
  assertCheck(
    'case3_macos_win_gui_appshot',
    'Fails R4_NOT_LINUX_HEADLESS, R2_HOST_COUPLED, and R1_LICENSE (vendored Mach-O & PE binaries)',
    case3.verdict.overallPass === false &&
      case3.verdict.failedRedlines.includes('R4_NOT_LINUX_HEADLESS') &&
      case3.verdict.failedRedlines.includes('R2_HOST_COUPLED') &&
      case3.verdict.failedRedlines.includes('R1_LICENSE'),
    case3.verdict
  );

  // 4. Transitive NPM GPL-3.0 + Missing License via --tgz
  const case4 = await runCliJson(['--tgz', fixtures.fixATgz]);
  const case4BlockerItems = case4.verdict.redline1_license.blockers.map((b) => b.item).join(' | ');
  assertCheck(
    'case4_npm_transitive_gpl_and_missing',
    'Catches live npm GPL-3.0 dependency (@knowvah/plantuml-themes-gpl) and missing-license dependency (gpl-3.0)',
    case4.verdict.overallPass === false &&
      case4.verdict.redline1_license.status === 'FAIL_BLOCKED' &&
      case4BlockerItems.includes('@knowvah/plantuml-themes-gpl') &&
      case4BlockerItems.includes('gpl-3.0@1.0.1'),
    case4.verdict.redline1_license
  );

  // 5. Python PyMuPDF in requirements.txt / pyproject.toml + PyPI dual-arch wheel check
  const case5 = await runCliJson(['--dir', fixtures.fixBDir]);
  const case5Blockers = JSON.stringify(case5.verdict.redline1_license.blockers);
  assertCheck(
    'case5_python_manifest_pymupdf',
    'Catches PyMuPDF AGPL-3.0 in requirements.txt/pyproject.toml and resolves transitive PyPI deps',
    case5.verdict.overallPass === false &&
      case5.verdict.redline1_license.status === 'FAIL_BLOCKED' &&
      /PyMuPDF/i.test(case5Blockers) &&
      case5.verdict.redline1_license.totalPyPIDepsAudited >= 3,
    case5.verdict.redline1_license
  );

  // 6. Stealth PEP 723 `# /// script` + bare `import fitz` + SKILL.md `uv run --with` / `pip install`
  const case6 = await runCliJson(['--dir', fixtures.fixCDir]);
  const case6Blockers = JSON.stringify(case6.verdict.redline1_license.blockers);
  assertCheck(
    'case6_pep723_bare_fitz_skill_md',
    'Catches bare `import fitz` -> PyMuPDF (AGPL-3.0), PEP 723 openpyxl, and SKILL.md `pip install pypandoc` -> pandoc GPL',
    case6.verdict.overallPass === false &&
      case6.verdict.redline1_license.status === 'FAIL_BLOCKED' &&
      /PyMuPDF/i.test(case6Blockers) &&
      /pandoc/i.test(case6Blockers),
    case6.verdict.redline1_license
  );

  // 7. System CLI calls to GPL/AGPL tools (`gs`, `pdftotext`, `pandoc`) + macOS `osascript`
  const case7 = await runCliJson(['--dir', fixtures.fixDDir]);
  const r1Bins = case7.verdict.redline1_license.blockers.map((b) => b.item);
  const r4Bins = case7.verdict.redline4_linux_headless.blockers.map((b) => b.item);
  assertCheck(
    'case7_system_cli_gpl_and_osascript',
    'Catches gs (AGPL), pdftotext (GPL), pandoc (GPL) in R1 AND osascript (MACOS_ONLY) in R4',
    case7.verdict.overallPass === false &&
      r1Bins.includes('gs') &&
      r1Bins.includes('pdftotext') &&
      r1Bins.includes('pandoc') &&
      r4Bins.includes('osascript'),
    { r1Bins, r4Bins }
  );

  // 8. Concurrent --batch mode verification
  const batchInputPath = path.join(FIXTURE_ROOT, 'batch_test_input.jsonl');
  const batchOutPath = path.join(FIXTURE_ROOT, 'batch_test_output.json');
  await fs.writeFile(
    batchInputPath,
    [
      JSON.stringify({ id: 'b1', npm: 'pathe@2.0.3' }),
      JSON.stringify({ id: 'b2', dir: fixtures.fixCDir }),
      JSON.stringify({ id: 'b3', npm: 'dsh-plugin-pdf@0.0.1' })
    ].join('\n') + '\n'
  );
  await execFileAsync(process.execPath, [
    AUDIT_CLI,
    '--batch',
    batchInputPath,
    '--concurrency',
    '3',
    '--out',
    batchOutPath
  ]);
  const batchResults = JSON.parse(await fs.readFile(batchOutPath, 'utf8'));
  assertCheck(
    'case8_batch_and_hollow_package',
    '--batch audits 3 items concurrently and catches dsh-plugin-pdf@0.0.1 missing LICENSE + prompt/readme-only hollow shell',
    Array.isArray(batchResults) &&
      batchResults.length === 3 &&
      batchResults[0].verdict.overallPass === true &&
      batchResults[1].verdict.overallPass === false &&
      batchResults[2].verdict.overallPass === false &&
      batchResults[2].verdict.failedRedlines.includes('R1_LICENSE') &&
      batchResults[2].verdict.failedRedlines.includes('R3_NO_STANDALONE_CODE_SUBSTANCE'),
    batchResults?.[2]?.verdict
  );

  // 9. Verifier #8 Bug-1 Regression: PEP 508 extras `[...]` inside TOML / PEP 723 / setup.py + inner quotes
  const fixEDir = path.join(FIXTURE_ROOT, 'fix-e-pep508-extras-and-setup-py');
  await fs.mkdir(fixEDir, { recursive: true });
  await fs.writeFile(path.join(fixEDir, 'LICENSE'), MIT_LICENSE_TEXT);
  await fs.writeFile(
    path.join(fixEDir, 'package.json'),
    JSON.stringify({ name: 'sb-batch-99-dsh-plugin-invoice-match', version: '1.0.0', license: 'MIT' }, null, 2)
  );
  await fs.writeFile(
    path.join(fixEDir, 'pyproject.toml'),
    `[project]\nname = "extras-test"\ndependencies = ["openpyxl[lxml]>=3.1.0", "pymupdf>=1.24.0; sys_platform == 'linux'"]\n`
  );
  await fs.writeFile(
    path.join(fixEDir, 'setup.py'),
    `from setuptools import setup\nsetup(name="extras-test", install_requires=["openpyxl[extra]>=3.1", "pypandoc>=1.13"])\n`
  );
  await fs.writeFile(
    path.join(fixEDir, 'reconcile.py'),
    `import argparse\nif __name__ == "__main__":\n    p = argparse.ArgumentParser()\n    p.add_argument("--data")\n`
  );
  const tomlParsedDirect = extractDepsFromToml(
    '[project]\ndependencies = ["httpx[http2]>=0.27.0", "pymupdf>=1.24.0"]\n'
  );
  const case9 = await runCliJson(['--dir', fixEDir]);
  const case9Blockers = JSON.stringify(case9.verdict.redline1_license.blockers);
  assertCheck(
    'case9_pep508_extras_bracket_regression',
    'extractDepsFromToml + setup.py preserve all items after pkg[extra] and catch pymupdf + pypandoc + de-host target_service_id',
    tomlParsedDirect.length === 2 &&
      tomlParsedDirect[1] === 'pymupdf>=1.24.0' &&
      case9.verdict.overallPass === false &&
      /PyMuPDF/i.test(case9Blockers) &&
      /pandoc/i.test(case9Blockers) &&
      case9.verdict.naming_and_interface.suggested_target_service_id === 'invoice-match',
    { tomlParsedDirect, verdict: case9.verdict }
  );

  // 10. Verifier #8 Bug-2 Regression: PyPI co-occurring RED_BLOCKED / WEAK_COPYLEFT + GREEN_PERMISSIVE classifiers
  const coGplNoOr = classifyPyPILicense({
    license: '',
    license_expression: null,
    classifiers: [
      'License :: OSI Approved :: MIT License',
      'License :: OSI Approved :: GNU General Public License v3 (GPLv3)'
    ]
  });
  const coGplClaimingMitOnly = classifyPyPILicense({
    license: 'MIT',
    license_expression: null,
    classifiers: [
      'License :: OSI Approved :: MIT License',
      'License :: OSI Approved :: GNU General Public License v3 (GPLv3)'
    ]
  });
  const coLgplNoOr = classifyPyPILicense({
    license: '',
    license_expression: null,
    classifiers: [
      'License :: OSI Approved :: MIT License',
      'License :: OSI Approved :: GNU Lesser General Public License v3 (LGPLv3)'
    ]
  });
  const coExplicitOr = classifyPyPILicense({
    license: 'MIT OR GPL-3.0-only',
    license_expression: null,
    classifiers: [
      'License :: OSI Approved :: MIT License',
      'License :: OSI Approved :: GNU General Public License v3 (GPLv3)'
    ]
  });
  const coDualPermissive = classifyPyPILicense({
    license: '',
    license_expression: null,
    classifiers: [
      'License :: OSI Approved :: Apache Software License',
      'License :: OSI Approved :: BSD License'
    ]
  });
  assertCheck(
    'case10_pypi_multi_classifier_regression',
    'Co-occurring GPL/LGPL + MIT classifiers block/flag unless explicit OR is verified, while Apache+BSD stays GREEN_PERMISSIVE',
    coGplNoOr.category === 'RED_BLOCKED' &&
      coGplClaimingMitOnly.category === 'RED_BLOCKED' &&
      coLgplNoOr.category === 'WEAK_COPYLEFT_FLAG' &&
      coExplicitOr.category === 'GREEN_PERMISSIVE' &&
      coDualPermissive.category === 'GREEN_PERMISSIVE',
    { coGplNoOr, coGplClaimingMitOnly, coLgplNoOr, coExplicitOr, coDualPermissive }
  );

  // 11. Addendum #7 Gates: 85-Point LLM-Native Haversine Gate + Pool A/B + State Model
  const fixFDir = path.join(FIXTURE_ROOT, 'fix-f-haversine-llm-native');
  await fs.mkdir(fixFDir, { recursive: true });
  await fs.writeFile(path.join(fixFDir, 'LICENSE'), MIT_LICENSE_TEXT);
  await fs.writeFile(
    path.join(fixFDir, 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-geo-distance', version: '1.0.0', license: 'MIT' }, null, 2)
  );
  await fs.writeFile(
    path.join(fixFDir, 'index.mjs'),
    `export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}\n`
  );
  const case11 = await runCliJson(['--dir', fixFDir]);
  assertCheck(
    'case11_addendum_llm_native_85plus_and_pools',
    'Flags trivial Haversine math package under R3_LLM_NATIVE_85PLUS and assigns POOL_A_DETERMINISTIC_OOTB + STATELESS_EPHEMERAL to fast-xml-parser',
    case11.verdict.overallPass === false &&
      case11.verdict.failedRedlines.includes('R3_LLM_NATIVE_85PLUS') &&
      case1.verdict.pool === 'POOL_A_DETERMINISTIC_OOTB' &&
      case1.verdict.state_model === 'STATELESS_EPHEMERAL',
    { case11Verdict: case11.verdict, case1Pool: case1.verdict.pool }
  );

  // 12. PSF-2.0 LICENSE text regression (#30/#31): typing-extensions / Python-2.0 / argparse must NOT false-positive as GPL,
  // while a file actually embedding full GPL Version [123] terms MUST still be blocked.
  const psf2SampleText = `A. HISTORY OF THE SOFTWARE
Footnotes:
(1) GPL-compatible doesn't mean that we're distributing Python under the GPL.
PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2
--------------------------------------------
1. This LICENSE AGREEMENT is between the Python Software Foundation ("PSF"), and the Licensee.
Notwithstanding the foregoing, with regard to derivative works based on Python 1.6.1 that incorporate non-separable material that was previously distributed under the GNU General Public License (GPL), the law of the Commonwealth of Virginia shall govern.
`;
  const psf2PlusFullGplText = `${psf2SampleText}
                    GNU GENERAL PUBLIC LICENSE
                       Version 3, 29 June 2007
Copyright (C) 2007 Free Software Foundation, Inc.
`;
  const fpPsf2 = fingerprintLicenseText(psf2SampleText);
  const fpPsf2PlusFullGpl = fingerprintLicenseText(psf2PlusFullGplText);

  const fixGDir = path.join(FIXTURE_ROOT, 'fix-g-python-psf2-typing-extensions');
  await fs.mkdir(fixGDir, { recursive: true });
  await fs.writeFile(path.join(fixGDir, 'LICENSE'), MIT_LICENSE_TEXT);
  await fs.writeFile(
    path.join(fixGDir, 'package.json'),
    JSON.stringify({ name: 'fixture-psf2-typing-extensions', version: '1.0.0', license: 'MIT' }, null, 2)
  );
  await fs.writeFile(path.join(fixGDir, 'requirements.txt'), 'typing-extensions==4.16.0\n');
  await fs.writeFile(
    path.join(fixGDir, 'ledger_engine.py'),
    `import argparse\nfrom typing_extensions import TypedDict\n\nclass Row(TypedDict):\n    amount_cents: int\n\ndef reconcile(rows: list[Row]) -> int:\n    return sum(r["amount_cents"] for r in rows)\n\nif __name__ == "__main__":\n    p = argparse.ArgumentParser()\n    p.add_argument("--data")\n`
  );
  // Ensure fresh license verification (no stale pre-patch dep-license cache)
  await fs.rm(path.join(__dirname, '.cache', 'dep-licenses', 'pypi_typing-extensions@4.16.0.json'), { force: true });
  const case12 = await runCliJson(['--dir', fixGDir, '--verify-dep-licenses']);
  assertCheck(
    'case12_psf2_license_fingerprint_regression',
    'PSF-2.0 LICENSE text (incl. live typing-extensions==4.16.0 wheel) passes as PSF-2.0 GREEN_PERMISSIVE while embedded full GPL Version 3 is still RED_BLOCKED',
    fpPsf2.detectedSpdx === 'PSF-2.0' &&
      fpPsf2.category === 'GREEN_PERMISSIVE' &&
      fpPsf2PlusFullGpl.detectedSpdx === 'GPL' &&
      fpPsf2PlusFullGpl.category === 'RED_BLOCKED' &&
      case12.verdict.redline1_license.status === 'PASS_PERMISSIVE' &&
      case12.verdict.redline1_license.unverifiedDepLicenseFiles.length === 0 &&
      case12.verdict.redline1_license.totalPyPIDepsAudited >= 1,
    { fpPsf2, fpPsf2PlusFullGpl, r1: case12.verdict.redline1_license }
  );

  const failedAssertions = assertions.filter((a) => !a.passed);
  const summaryOutput = {
    suite: 'SSP Enterprise Capability Market — audit_package.mjs Self-Test Suite (incl. Verifier #8 Regressions, #7 Addendum Gates & #31 PSF-2.0 Fix)',
    executedAt: new Date().toISOString(),
    totalCases: 12,
    totalAssertions: assertions.length,
    passedAssertions: assertions.length - failedAssertions.length,
    failedAssertions: failedAssertions.length,
    allPassed: failedAssertions.length === 0,
    assertions,
    caseVerdicts: {
      case1_clean_permissive_fast_xml_parser: {
        target: case1.target,
        verdict: case1.verdict
      },
      case2_dsh_host_coupled_dsh_session: {
        target: case2.target,
        verdict: case2.verdict
      },
      case3_macos_windows_gui_dsh_plugin_appshot: {
        target: case3.target,
        verdict: case3.verdict
      },
      case4_npm_transitive_gpl_and_missing_license_tgz: {
        target: case4.target,
        verdict: case4.verdict
      },
      case5_python_manifest_pymupdf: {
        target: case5.target,
        verdict: case5.verdict
      },
      case6_pep723_bare_fitz_and_skill_md: {
        target: case6.target,
        verdict: case6.verdict
      },
      case7_system_cli_gs_pdftotext_pandoc_osascript: {
        target: case7.target,
        verdict: case7.verdict
      },
      case8_batch_hollow_dsh_plugin_pdf: {
        target: batchResults[2].target,
        verdict: batchResults[2].verdict
      }
    }
  };

  await fs.writeFile(RESULTS_OUT, JSON.stringify(summaryOutput, null, 2) + '\n', 'utf8');
  console.log(`\nWrote self-test report to ${RESULTS_OUT}`);

  if (failedAssertions.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
