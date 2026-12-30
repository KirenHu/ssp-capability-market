// Redline 1: SPDX Compound Expression Parser, PyPI/NPM License Classifier, & LICENSE File Text Verifier
import {
  GREEN_PERMISSIVE_SPDX,
  WEAK_COPYLEFT_PREFIXES,
  RED_BLOCKED_PREFIXES
} from './constants.mjs';

const CATEGORY_RANK = {
  GREEN_PERMISSIVE: 0,
  WEAK_COPYLEFT_FLAG: 1,
  RED_BLOCKED: 2
};

// Map common human-readable / PyPI classifier / legacy aliases to canonical SPDX IDs
const LICENSE_ALIASES = new Map([
  ['mit', 'MIT'],
  ['mit license', 'MIT'],
  ['the mit license', 'MIT'],
  ['the mit license (mit)', 'MIT'],
  ['expat', 'MIT'],
  ['mit/x11', 'MIT'],
  ['mit-0', 'MIT-0'],
  ['mit no attribution', 'MIT-0'],
  ['mit-cmu', 'MIT-CMU'],
  ['cmu', 'MIT-CMU'],
  ['historical permission notice and disclaimer', 'HPND'],
  ['historical permission notice and disclaimer (hpnd)', 'HPND'],
  ['hpnd', 'HPND'],
  ['apache 2', 'Apache-2.0'],
  ['apache 2.0', 'Apache-2.0'],
  ['apache-2', 'Apache-2.0'],
  ['apache-2.0', 'Apache-2.0'],
  ['apache license 2.0', 'Apache-2.0'],
  ['apache license, version 2.0', 'Apache-2.0'],
  ['apache software license', 'Apache-2.0'],
  ['asl 2', 'Apache-2.0'],
  ['bsd', 'BSD-3-Clause'],
  ['bsd license', 'BSD-3-Clause'],
  ['new bsd', 'BSD-3-Clause'],
  ['new bsd license', 'BSD-3-Clause'],
  ['modified bsd', 'BSD-3-Clause'],
  ['revised bsd', 'BSD-3-Clause'],
  ['3-clause bsd', 'BSD-3-Clause'],
  ['3-clause bsd license', 'BSD-3-Clause'],
  ['bsd 3-clause', 'BSD-3-Clause'],
  ['bsd 3-clause license', 'BSD-3-Clause'],
  ['bsd-3-clause', 'BSD-3-Clause'],
  ['simplified bsd', 'BSD-2-Clause'],
  ['2-clause bsd', 'BSD-2-Clause'],
  ['bsd 2-clause', 'BSD-2-Clause'],
  ['bsd 2-clause license', 'BSD-2-Clause'],
  ['bsd-2-clause', 'BSD-2-Clause'],
  ['0bsd', '0BSD'],
  ['bsd zero clause license', '0BSD'],
  ['zero-clause bsd', '0BSD'],
  ['isc', 'ISC'],
  ['isc license', 'ISC'],
  ['isc license (iscl)', 'ISC'],
  ['psf', 'PSF-2.0'],
  ['psf-2.0', 'PSF-2.0'],
  ['psfl', 'PSF-2.0'],
  ['python software foundation', 'PSF-2.0'],
  ['python software foundation license', 'PSF-2.0'],
  ['python-2.0', 'Python-2.0'],
  ['python license (cnri python license)', 'Python-2.0'],
  ['zlib', 'Zlib'],
  ['zlib/libpng license', 'Zlib'],
  ['unlicense', 'Unlicense'],
  ['the unlicense', 'Unlicense'],
  ['the unlicense (unlicense)', 'Unlicense'],
  ['public domain', 'Unlicense'],
  ['cc0', 'CC0-1.0'],
  ['cc0 1.0', 'CC0-1.0'],
  ['cc0-1.0', 'CC0-1.0'],
  ['cc0 1.0 universal (cc0 1.0) public domain dedication', 'CC0-1.0'],
  ['blueoak-1.0.0', 'BlueOak-1.0.0'],
  ['blue oak model license 1.0.0', 'BlueOak-1.0.0'],
  ['bsl-1.0', 'BSL-1.0'],
  ['boost software license', 'BSL-1.0'],
  ['boost software license 1.0', 'BSL-1.0'],
  ['boost software license 1.0 (bsl-1.0)', 'BSL-1.0'],
  ['artistic-2.0', 'Artistic-2.0'],
  ['artistic license 2.0', 'Artistic-2.0'],
  // Weak copyleft
  ['mpl-2.0', 'MPL-2.0'],
  ['mpl 2.0', 'MPL-2.0'],
  ['mozilla public license 2.0', 'MPL-2.0'],
  ['mozilla public license 2.0 (mpl 2.0)', 'MPL-2.0'],
  ['lgpl', 'LGPL-2.1-or-later'],
  ['lgpl-2.1', 'LGPL-2.1-only'],
  ['lgpl-3.0', 'LGPL-3.0-only'],
  ['lgplv2+', 'LGPL-2.0-or-later'],
  ['lgplv3', 'LGPL-3.0-only'],
  ['lgplv3+', 'LGPL-3.0-or-later'],
  ['gnu library or lesser general public license (lgpl)', 'LGPL-2.1-or-later'],
  ['gnu lesser general public license v2 (lgplv2)', 'LGPL-2.0-only'],
  ['gnu lesser general public license v2 or later (lgplv2+)', 'LGPL-2.0-or-later'],
  ['gnu lesser general public license v3 (lgplv3)', 'LGPL-3.0-only'],
  ['gnu lesser general public license v3 or later (lgplv3+)', 'LGPL-3.0-or-later'],
  ['epl-1.0', 'EPL-1.0'],
  ['epl-2.0', 'EPL-2.0'],
  ['eclipse public license 1.0 (epl-1.0)', 'EPL-1.0'],
  ['eclipse public license 2.0 (epl-2.0)', 'EPL-2.0'],
  ['cddl-1.0', 'CDDL-1.0'],
  ['cddl-1.1', 'CDDL-1.1'],
  // Hard blocked
  ['agpl', 'AGPL-3.0-or-later'],
  ['agpl-3.0', 'AGPL-3.0-only'],
  ['agplv3', 'AGPL-3.0-only'],
  ['agplv3+', 'AGPL-3.0-or-later'],
  ['gnu affero general public license v3', 'AGPL-3.0-only'],
  ['gnu affero general public license v3 or later (agplv3+)', 'AGPL-3.0-or-later'],
  ['gpl', 'GPL-3.0-or-later'],
  ['gpl-2.0', 'GPL-2.0-only'],
  ['gpl-3.0', 'GPL-3.0-only'],
  ['gplv2', 'GPL-2.0-only'],
  ['gplv2+', 'GPL-2.0-or-later'],
  ['gplv3', 'GPL-3.0-only'],
  ['gplv3+', 'GPL-3.0-or-later'],
  ['gnu general public license (gpl)', 'GPL-2.0-or-later'],
  ['gnu general public license v2 (gplv2)', 'GPL-2.0-only'],
  ['gnu general public license v2 or later (gplv2+)', 'GPL-2.0-or-later'],
  ['gnu general public license v3 (gplv3)', 'GPL-3.0-only'],
  ['gnu general public license v3 or later (gplv3+)', 'GPL-3.0-or-later'],
  ['busl-1.1', 'BUSL-1.1'],
  ['bsl 1.1', 'BUSL-1.1'],
  ['business source license 1.1', 'BUSL-1.1'],
  ['sspl-1.0', 'SSPL-1.0'],
  ['sspl', 'SSPL-1.0'],
  ['unlicensed', 'UNLICENSED'],
  ['proprietary', 'PROPRIETARY'],
  ['other/proprietary license', 'PROPRIETARY']
]);

function classifySingleLicenseAtom(rawAtom) {
  const cleaned = String(rawAtom || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!cleaned) {
    return { spdx: 'MISSING', category: 'RED_BLOCKED', reason: 'Missing or empty license declaration' };
  }

  // Strip "WITH <exception>" suffix for base evaluation unless exception changes category
  const withSplit = cleaned.split(/\s+WITH\s+/i);
  const baseAtom = withSplit[0].trim();
  const exceptionName = withSplit[1]?.trim() || null;

  const lower = baseAtom.toLowerCase();
  const aliased = LICENSE_ALIASES.get(lower);
  const spdxCandidate = aliased || baseAtom;
  const upper = spdxCandidate.toUpperCase();

  // Critical guard: Business Source License vs Boost Software License
  if (/BUSINESS\s+SOURCE\s+LICENSE/i.test(baseAtom) || upper.startsWith('BUSL') || /^BSL[-\s]?1\.1$/i.test(upper)) {
    return { spdx: 'BUSL-1.1', category: 'RED_BLOCKED', reason: 'Business Source License (BUSL-1.1) is non-open-source.' };
  }

  // Check Commons Clause
  if (/COMMONS[\s-]+CLAUSE/i.test(cleaned) || (exceptionName && /COMMONS/i.test(exceptionName))) {
    return { spdx: 'Commons-Clause', category: 'RED_BLOCKED', reason: 'Commons Clause commercial restriction.' };
  }

  if (GREEN_PERMISSIVE_SPDX.has(upper)) {
    return { spdx: spdxCandidate, category: 'GREEN_PERMISSIVE', reason: null };
  }

  // BSD-4-Clause (advertising clause) is NOT in GREEN_PERMISSIVE
  if (upper === 'BSD-4-CLAUSE' || /4-CLAUSE\s+BSD/i.test(baseAtom)) {
    return { spdx: 'BSD-4-Clause', category: 'WEAK_COPYLEFT_FLAG', reason: 'BSD-4-Clause contains original advertising clause.' };
  }

  // Check Weak Copyleft BEFORE GPL so LGPL matches WEAK_COPYLEFT_FLAG rather than GPL!
  for (const pref of WEAK_COPYLEFT_PREFIXES) {
    if (upper.startsWith(pref) || (pref === 'LGPL-' && /\bLGPL\b|LESSER\s+GENERAL\s+PUBLIC/i.test(baseAtom))) {
      return {
        spdx: spdxCandidate,
        category: 'WEAK_COPYLEFT_FLAG',
        reason: `Weak copyleft license (${spdxCandidate}) flagged under strict permissive policy.`
      };
    }
  }
  if (/MOZILLA\s+PUBLIC\s+LICENSE/i.test(baseAtom)) {
    return { spdx: 'MPL-2.0', category: 'WEAK_COPYLEFT_FLAG', reason: 'Weak copyleft license (MPL).' };
  }
  if (/ECLIPSE\s+PUBLIC\s+LICENSE/i.test(baseAtom)) {
    return { spdx: 'EPL-2.0', category: 'WEAK_COPYLEFT_FLAG', reason: 'Weak copyleft license (EPL).' };
  }

  // Check Hard Blocked
  for (const pref of RED_BLOCKED_PREFIXES) {
    if (upper.startsWith(pref)) {
      return { spdx: spdxCandidate, category: 'RED_BLOCKED', reason: `Blocked license (${spdxCandidate}).` };
    }
  }
  if (/AFFERO\s+GENERAL\s+PUBLIC|AGPL/i.test(baseAtom)) {
    return { spdx: 'AGPL-3.0', category: 'RED_BLOCKED', reason: 'Strong network copyleft (AGPL).' };
  }
  if (/GENERAL\s+PUBLIC\s+LICENSE|\bGPL\b/i.test(baseAtom)) {
    return { spdx: 'GPL', category: 'RED_BLOCKED', reason: 'Strong copyleft (GPL).' };
  }
  if (/NON[-\s]?COMMERCIAL|CC[-\s]BY[-\s]NC/i.test(baseAtom)) {
    return { spdx: 'Non-Commercial', category: 'RED_BLOCKED', reason: 'Non-commercial restriction.' };
  }
  if (/SHARE[-\s]?ALIKE|CC[-\s]BY[-\s]SA/i.test(baseAtom)) {
    return { spdx: 'CC-BY-SA', category: 'RED_BLOCKED', reason: 'ShareAlike copyleft restriction.' };
  }
  if (/SERVER\s+SIDE\s+PUBLIC\s+LICENSE|\bSSPL\b/i.test(baseAtom)) {
    return { spdx: 'SSPL-1.0', category: 'RED_BLOCKED', reason: 'SSPL blocked license.' };
  }

  // Multi-line or long free-text prose sometimes embedded directly in PyPI info.license!
  if (cleaned.length > 80 || cleaned.includes('\n')) {
    const detected = fingerprintLicenseText(cleaned);
    if (detected.detectedSpdx && detected.category === 'GREEN_PERMISSIVE') {
      return { spdx: detected.detectedSpdx, category: 'GREEN_PERMISSIVE', reason: null };
    }
    if (detected.detectedSpdx) {
      return { spdx: detected.detectedSpdx, category: detected.category, reason: detected.reason };
    }
  }

  return {
    spdx: `UNKNOWN(${cleaned.slice(0, 60)})`,
    category: 'RED_BLOCKED',
    reason: `Unrecognized or ambiguous license: "${cleaned.slice(0, 80)}"`
  };
}

// Tokenize and evaluate compound SPDX expression: e.g. "(MIT OR Apache-2.0)" or "(MIT AND Zlib)"
function evaluateSpdxExpression(expr) {
  const s = expr.trim();
  // Tokenize parentheses, AND, OR, WITH-attached identifiers
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++;
      continue;
    }
    if (s[i] === '(' || s[i] === ')') {
      tokens.push(s[i]);
      i++;
      continue;
    }
    // Read word
    let start = i;
    while (i < s.length && !/[\s()]/.test(s[i])) i++;
    const word = s.slice(start, i);
    const upper = word.toUpperCase();
    if (upper === 'AND' || upper === 'OR') {
      tokens.push(upper);
    } else if (upper === 'WITH' && tokens.length > 0) {
      // Attach "WITH <nextWord>" to previous atom token
      while (i < s.length && /\s/.test(s[i])) i++;
      let exStart = i;
      while (i < s.length && !/[\s()]/.test(s[i])) i++;
      const exWord = s.slice(exStart, i);
      tokens[tokens.length - 1] = `${tokens[tokens.length - 1]} WITH ${exWord}`;
    } else {
      // If previous token was also an atom (multi-word license name like "Apache 2.0" or "BSD 3-Clause"), merge them!
      if (
        tokens.length > 0 &&
        tokens[tokens.length - 1] !== '(' &&
        tokens[tokens.length - 1] !== ')' &&
        tokens[tokens.length - 1] !== 'AND' &&
        tokens[tokens.length - 1] !== 'OR'
      ) {
        tokens[tokens.length - 1] = `${tokens[tokens.length - 1]} ${word}`;
      } else {
        tokens.push(word);
      }
    }
  }

  let pos = 0;
  function parseOr() {
    let left = parseAnd();
    while (pos < tokens.length && tokens[pos] === 'OR') {
      pos++;
      const right = parseAnd();
      // Under OR dual-licensing, licensee elects the MOST permissive option
      left = CATEGORY_RANK[left.category] <= CATEGORY_RANK[right.category] ? left : right;
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    while (pos < tokens.length && tokens[pos] === 'AND') {
      pos++;
      const right = parsePrimary();
      // Under AND conjunctive licensing, licensee must obey BOTH (worst wins)
      left = CATEGORY_RANK[left.category] >= CATEGORY_RANK[right.category] ? left : right;
    }
    return left;
  }

  function parsePrimary() {
    if (pos >= tokens.length) {
      return { spdx: 'MISSING', category: 'RED_BLOCKED', reason: 'Empty license expression' };
    }
    if (tokens[pos] === '(') {
      pos++;
      const inner = parseOr();
      if (tokens[pos] === ')') pos++;
      return inner;
    }
    const tok = tokens[pos++];
    return classifySingleLicenseAtom(tok);
  }

  const res = parseOr();
  if (pos !== tokens.length) {
    // Unbalanced tokens -> fallback to single-string classification
    return classifySingleLicenseAtom(s);
  }
  return res;
}

// Normalize npm package.json `license` + legacy `licenses` field
export function classifyNpmLicense(pkgJson, fallbackLicenseText = null) {
  let raw = pkgJson?.license;
  if (raw && typeof raw === 'object') {
    raw = raw.type || raw.name || '';
  }
  if (!raw && Array.isArray(pkgJson?.licenses) && pkgJson.licenses.length > 0) {
    const types = pkgJson.licenses
      .map((l) => (typeof l === 'string' ? l : l?.type || l?.name || ''))
      .filter(Boolean);
    // Legacy npm array `licenses: [{type: "MIT"}, {type: "GPL"}]` historically meant dual-licensed OR
    raw = types.join(' OR ');
  }

  const rawStr = typeof raw === 'string' ? raw.trim() : '';

  // Handle "SEE LICENSE IN <file>"
  if (/^SEE\s+LICENSE\s+IN\s+/i.test(rawStr)) {
    if (fallbackLicenseText) {
      const fp = fingerprintLicenseText(fallbackLicenseText);
      if (fp.detectedSpdx) {
        return {
          rawDeclared: rawStr,
          effectiveSpdx: fp.detectedSpdx,
          category: fp.category,
          reason: fp.reason
        };
      }
    }
    return {
      rawDeclared: rawStr,
      effectiveSpdx: 'SEE-LICENSE-UNVERIFIED',
      category: 'RED_BLOCKED',
      reason: `"${rawStr}" could not be verified to a standard permissive license.`
    };
  }

  if (!rawStr) {
    return {
      rawDeclared: null,
      effectiveSpdx: 'MISSING',
      category: 'RED_BLOCKED',
      reason: 'Missing license field in package.json'
    };
  }

  // Legacy slash/comma dual expressions like "MIT/Apache-2.0" or "MIT, Apache-2.0"
  let normalizedExpr = rawStr;
  if (/^[A-Za-z0-9.-]+\s*\/\s*[A-Za-z0-9.-]+$/.test(rawStr) && !/^MIT\/X11$/i.test(rawStr)) {
    normalizedExpr = rawStr.replace(/\s*\/\s*/g, ' OR ');
  }

  const evaluated = evaluateSpdxExpression(normalizedExpr);
  return {
    rawDeclared: rawStr,
    effectiveSpdx: evaluated.spdx,
    category: evaluated.category,
    reason: evaluated.reason
  };
}

// Normalize PyPI metadata (`info.license_expression`, `info.classifiers`, `info.license`)
export function classifyPyPILicense(info, fallbackLicenseText = null) {
  const licExpr = typeof info?.license_expression === 'string' ? info.license_expression.trim() : '';
  const rawLic = typeof info?.license === 'string' ? info.license.trim() : '';
  const classifiers = Array.isArray(info?.classifiers)
    ? info.classifiers.filter((c) => c.startsWith('License ::'))
    : [];

  // 1. PEP 639 license_expression is authoritative SPDX
  if (licExpr && licExpr.toUpperCase() !== 'UNKNOWN') {
    const ev = evaluateSpdxExpression(licExpr);
    return {
      rawDeclared: licExpr,
      effectiveSpdx: ev.spdx,
      category: ev.category,
      reason: ev.reason
    };
  }

  // 2. Check classifiers + info.license together
  const classifierAtoms = classifiers
    .map((c) => c.split('::').pop()?.trim())
    .filter((x) => x && x !== 'OSI Approved');

  let rawLicEval = null;
  let hasExplicitPermissiveDualOr = false;

  if (rawLic && rawLic.toUpperCase() !== 'UNKNOWN') {
    const isLongProse = rawLic.length > 80 || rawLic.includes('\n') || /dual\s+licensed/i.test(rawLic);
    if (isLongProse) {
      if (/dual\s+licensed/i.test(rawLic) && /\bor\b/i.test(rawLic)) {
        const parts = rawLic.replace(/^dual\s+licensed\s*[-:]?\s*/i, '').split(/\s+or\s+/i);
        const evalParts = parts.map((p) => classifySingleLicenseAtom(p));
        rawLicEval = evalParts.reduce((a, b) =>
          CATEGORY_RANK[a.category] <= CATEGORY_RANK[b.category] ? a : b
        );
        if (rawLicEval.category === 'GREEN_PERMISSIVE') {
          hasExplicitPermissiveDualOr = true;
        }
      } else {
        rawLicEval = classifySingleLicenseAtom(rawLic);
      }
    } else {
      rawLicEval = evaluateSpdxExpression(rawLic);
      if (/\bOR\b/i.test(rawLic) && rawLicEval.category === 'GREEN_PERMISSIVE') {
        hasExplicitPermissiveDualOr = true;
      }
    }
  }

  if (
    !hasExplicitPermissiveDualOr &&
    fallbackLicenseText &&
    /(?:dual[-\s]+licens|\bunder\s+either\b|\bchoose\s+either\b|\bor\s+at\s+your\s+option\b)/i.test(fallbackLicenseText)
  ) {
    const fp = fingerprintLicenseText(fallbackLicenseText);
    if (fp.category === 'GREEN_PERMISSIVE') {
      hasExplicitPermissiveDualOr = true;
    }
  }

  let classifierEval = null;
  if (classifierAtoms.length > 0) {
    const classEvals = classifierAtoms.map((a) => classifySingleLicenseAtom(a));
    // Only allow permissive election over a copyleft/proprietary classifier when explicit OR / dual-licensing is verified;
    // otherwise co-occurring RED_BLOCKED or WEAK_COPYLEFT_FLAG + GREEN_PERMISSIVE takes the WORST (most restrictive) rank!
    if (hasExplicitPermissiveDualOr && classEvals.some((e) => e.category === 'GREEN_PERMISSIVE')) {
      classifierEval = classEvals.find((e) => e.category === 'GREEN_PERMISSIVE');
    } else {
      classifierEval = classEvals.reduce((worst, cur) =>
        CATEGORY_RANK[cur.category] > CATEGORY_RANK[worst.category] ? cur : worst
      );
    }
  }

  const candidates = [rawLicEval, classifierEval].filter(Boolean);
  const knownCandidates = candidates.filter((c) => !String(c.spdx).startsWith('UNKNOWN('));
  if (knownCandidates.length > 0) {
    const chosen = hasExplicitPermissiveDualOr
      ? knownCandidates.find((c) => c.category === 'GREEN_PERMISSIVE') || knownCandidates[0]
      : knownCandidates.reduce((worst, cur) =>
          CATEGORY_RANK[cur.category] > CATEGORY_RANK[worst.category] ? cur : worst
        );
    return {
      rawDeclared: rawLic || classifiers.join(' | '),
      effectiveSpdx: chosen.spdx,
      category: chosen.category,
      reason: chosen.reason
    };
  }

  if (fallbackLicenseText) {
    const fp = fingerprintLicenseText(fallbackLicenseText);
    if (fp.detectedSpdx) {
      return {
        rawDeclared: rawLic || 'FROM_LICENSE_FILE',
        effectiveSpdx: fp.detectedSpdx,
        category: fp.category,
        reason: fp.reason
      };
    }
  }

  return {
    rawDeclared: rawLic || (classifiers.length ? classifiers.join(' | ') : null),
    effectiveSpdx: 'MISSING_OR_UNKNOWN',
    category: 'RED_BLOCKED',
    reason: 'Missing or unrecognized PyPI license metadata'
  };
}

// Fingerprint actual LICENSE / COPYING file text to catch undeclared or mismatched copyleft/proprietary licenses
export function fingerprintLicenseText(text) {
  const t = String(text || '');
  if (!t.trim()) {
    return { detectedSpdx: null, category: 'RED_BLOCKED', reason: 'Empty LICENSE file' };
  }

  // 1. Check hard blockers in LICENSE text first!
  if (/COMMONS\s+CLAUSE\s+LICENSE\s+CONDITION/i.test(t)) {
    return { detectedSpdx: 'Commons-Clause', category: 'RED_BLOCKED', reason: 'LICENSE text contains Commons Clause.' };
  }
  if (/BUSINESS\s+SOURCE\s+LICENSE\s+1\.1/i.test(t)) {
    return { detectedSpdx: 'BUSL-1.1', category: 'RED_BLOCKED', reason: 'LICENSE text is Business Source License 1.1.' };
  }
  if (/SERVER\s+SIDE\s+PUBLIC\s+LICENSE/i.test(t)) {
    return { detectedSpdx: 'SSPL-1.0', category: 'RED_BLOCKED', reason: 'LICENSE text is Server Side Public License.' };
  }
  if (/GNU\s+AFFERO\s+GENERAL\s+PUBLIC\s+LICENSE/i.test(t)) {
    // Check if dual-licensed with MIT/Apache in the same LICENSE file
    if (!/Permission is hereby granted, free of charge/i.test(t) && !/Apache License[\s\S]{0,40}Version 2\.0/i.test(t)) {
      return { detectedSpdx: 'AGPL-3.0', category: 'RED_BLOCKED', reason: 'LICENSE text is GNU Affero General Public License.' };
    }
  }
  if (/GNU\s+LESSER\s+GENERAL\s+PUBLIC\s+LICENSE|GNU\s+LIBRARY\s+GENERAL\s+PUBLIC\s+LICENSE/i.test(t)) {
    if (!/Permission is hereby granted, free of charge/i.test(t)) {
      return { detectedSpdx: 'LGPL', category: 'WEAK_COPYLEFT_FLAG', reason: 'LICENSE text is GNU Lesser General Public License.' };
    }
  }
  if (/GNU\s+GENERAL\s+PUBLIC\s+LICENSE/i.test(t) && !/LESSER\s+GENERAL\s+PUBLIC/i.test(t)) {
    const hasFullGplHeader = /GNU\s+GENERAL\s+PUBLIC\s+LICENSE\s*\n\s*Version\s+[123]\b/i.test(t);
    const hasPsf2 = /PYTHON\s+SOFTWARE\s+FOUNDATION\s+LICENSE\s+VERSION\s+2/i.test(t);
    const hasMitOrApache =
      /Permission is hereby granted, free of charge/i.test(t) || /Apache License[\s\S]{0,40}Version 2\.0/i.test(t);
    if (!hasMitOrApache && (!hasPsf2 || hasFullGplHeader)) {
      return { detectedSpdx: 'GPL', category: 'RED_BLOCKED', reason: 'LICENSE text is GNU General Public License.' };
    }
  }
  if (/Creative\s+Commons[\s\S]{0,80}NonCommercial/i.test(t)) {
    return { detectedSpdx: 'CC-BY-NC', category: 'RED_BLOCKED', reason: 'LICENSE text is Creative Commons NonCommercial.' };
  }
  if (/Mozilla\s+Public\s+License\s+Version\s+2\.0/i.test(t)) {
    return { detectedSpdx: 'MPL-2.0', category: 'WEAK_COPYLEFT_FLAG', reason: 'LICENSE text is MPL-2.0.' };
  }

  // 2. Check permissive fingerprints
  if (/Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(t)) {
    return { detectedSpdx: 'MIT', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/Permission to use, copy, modify, and\/or distribute this software for any purpose/i.test(t)) {
    return {
      detectedSpdx: /with or without fee is hereby granted\./i.test(t) && !/provided that the above copyright/i.test(t) ? '0BSD' : 'ISC',
      category: 'GREEN_PERMISSIVE',
      reason: null
    };
  }
  if (/Apache License[\s\S]{0,60}Version 2\.0/i.test(t) || /http:\/\/www\.apache\.org\/licenses\/LICENSE-2\.0/i.test(t)) {
    return { detectedSpdx: 'Apache-2.0', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/Boost Software License\s*-\s*Version 1\.0/i.test(t)) {
    return { detectedSpdx: 'BSL-1.0', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/Redistribution and use in source and binary forms, with or without[\s\S]{0,40}modification, are permitted/i.test(t)) {
    if (/All advertising materials mentioning features or use of this software/i.test(t)) {
      return { detectedSpdx: 'BSD-4-Clause', category: 'WEAK_COPYLEFT_FLAG', reason: 'BSD-4-Clause advertising clause.' };
    }
    const is3 = /Neither the name of|endorse or promote products/i.test(t);
    return { detectedSpdx: is3 ? 'BSD-3-Clause' : 'BSD-2-Clause', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2/i.test(t)) {
    return { detectedSpdx: 'PSF-2.0', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/This is free and unencumbered software released into the public domain/i.test(t)) {
    return { detectedSpdx: 'Unlicense', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/CC0 1\.0 Universal/i.test(t)) {
    return { detectedSpdx: 'CC0-1.0', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/Blue Oak Model License[\s\S]{0,40}1\.0\.0/i.test(t)) {
    return { detectedSpdx: 'BlueOak-1.0.0', category: 'GREEN_PERMISSIVE', reason: null };
  }
  if (/The origin of this software must not be misrepresented[\s\S]{0,200}Altered source versions must be plainly marked/i.test(t)) {
    return { detectedSpdx: 'Zlib', category: 'GREEN_PERMISSIVE', reason: null };
  }

  return { detectedSpdx: null, category: 'UNKNOWN', reason: 'Could not fingerprint LICENSE text automatically' };
}

export function isLicenseFileName(baseName) {
  return /^(?:LICEN[CS]E|COPYING|NOTICE|COPYRIGHT|PATENTS|UNLICENSE)(?:[-._].*)?$/i.test(baseName);
}
