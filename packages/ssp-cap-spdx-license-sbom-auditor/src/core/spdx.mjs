/**
 * Recursive-descent SPDX 2.3 boolean expression parser, risk classifier,
 * policy solver & cross-package incompatibility detector (zero dependencies).
 */

export const LICENSE_POLICIES = Object.freeze({
  "commercial-permissive": {
    id: "commercial-permissive",
    label: "Commercial Permissive Only",
    allowNetworkCopyleft: false,
    allowStrongCopyleft: false,
    allowWeakCopyleft: false,
    allowRestrictiveSourceAvailable: false,
    allowProprietary: false,
    allowUnknown: false,
  },
  "weak-copyleft-ok": {
    id: "weak-copyleft-ok",
    label: "Commercial + Weak Copyleft (LGPL/MPL)",
    allowNetworkCopyleft: false,
    allowStrongCopyleft: false,
    allowWeakCopyleft: true,
    allowRestrictiveSourceAvailable: false,
    allowProprietary: false,
    allowUnknown: false,
  },
  "mit-apache-only": {
    id: "mit-apache-only",
    label: "Strict Allowlist (MIT / Apache-2.0 / BSD / ISC)",
    strictAllowIds: new Set(["MIT", "MIT-0", "Apache-2.0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Unlicense", "CC0-1.0", "0BSD", "BlueOak-1.0.0"]),
    allowNetworkCopyleft: false,
    allowStrongCopyleft: false,
    allowWeakCopyleft: false,
    allowRestrictiveSourceAvailable: false,
    allowProprietary: false,
    allowUnknown: false,
  },
  "open-source-gpl3": {
    id: "open-source-gpl3",
    label: "Open-Source GPLv3 Compatible",
    allowNetworkCopyleft: false,
    allowStrongCopyleft: true,
    allowWeakCopyleft: true,
    allowRestrictiveSourceAvailable: false,
    allowProprietary: false,
    allowUnknown: false,
  },
});

const ALIAS_MAP = new Map([
  ["APACHE 2.0", "Apache-2.0"],
  ["APACHE-2", "Apache-2.0"],
  ["APACHE2", "Apache-2.0"],
  ["APACHE LICENSE 2.0", "Apache-2.0"],
  ["APACHE LICENSE, VERSION 2.0", "Apache-2.0"],
  ["BSD", "BSD-3-Clause"],
  ["BSD-3", "BSD-3-Clause"],
  ["BSD 3-CLAUSE", "BSD-3-Clause"],
  ["BSD-2", "BSD-2-Clause"],
  ["BSD 2-CLAUSE", "BSD-2-Clause"],
  ["MIT LICENSE", "MIT"],
  ["THE MIT LICENSE", "MIT"],
  ["PSF", "PSF-2.0"],
  ["PYTHON SOFTWARE FOUNDATION LICENSE", "PSF-2.0"],
  ["GPLV3", "GPL-3.0-only"],
  ["GPL-3.0", "GPL-3.0-only"],
  ["GPL-3.0+", "GPL-3.0-or-later"],
  ["GPLV2", "GPL-2.0-only"],
  ["GPL-2.0", "GPL-2.0-only"],
  ["GPL-2.0+", "GPL-2.0-or-later"],
  ["LGPL-3.0", "LGPL-3.0-only"],
  ["LGPL-2.1", "LGPL-2.1-only"],
  ["AGPL-3.0", "AGPL-3.0-only"],
  ["PUBLIC DOMAIN", "CC0-1.0"],
  ["NONE", "NONE"],
  ["NOASSERTION", "NOASSERTION"],
  ["UNLICENSED", "UNLICENSED"],
]);

const PERMISSIVE_IDS = new Set([
  "MIT", "MIT-0", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSD-1-Clause",
  "0BSD", "BlueOak-1.0.0", "PSF-2.0", "Zlib", "Artistic-2.0", "JSON", "Python-2.0",
  "PostgreSQL", "NCSA", "curl", "OpenSSL", "Ruby", "Unicode-DFS-2016", "Unicode-3.0",
]);

const PUBLIC_DOMAIN_IDS = new Set(["CC0-1.0", "Unlicense", "WTFPL"]);

const WEAK_COPYLEFT_IDS = new Set([
  "MPL-2.0", "MPL-1.1", "LGPL-2.1-only", "LGPL-2.1-or-later",
  "LGPL-3.0-only", "LGPL-3.0-or-later", "EPL-2.0", "EPL-1.0", "CDDL-1.0", "EUPL-1.2",
]);

const STRONG_COPYLEFT_IDS = new Set([
  "GPL-2.0-only", "GPL-2.0-or-later", "GPL-3.0-only", "GPL-3.0-or-later",
  "OSL-3.0", "CPAL-1.0",
]);

const NETWORK_COPYLEFT_IDS = new Set([
  "AGPL-3.0-only", "AGPL-3.0-or-later", "SSPL-1.0",
]);

const SOURCE_AVAILABLE_RESTRICTIVE_IDS = new Set([
  "BUSL-1.1", "BSL-1.0", "Elastic-2.0", "CC-BY-NC-4.0", "CC-BY-NC-SA-4.0", "CC-BY-ND-4.0",
  "Parity-7.0.0", "Commons-Clause", "Server-Side-Public-License",
]);

const LIBRARY_SAFE_EXCEPTIONS = new Set([
  "Classpath-exception-2.0",
  "GCC-exception-3.1",
  "LLVM-exception",
  "Autoconf-exception-2.0",
  "Bison-exception-2.2",
  "Font-exception-2.0",
  "Universal-FOSS-exception-1.0",
  "Libtool-exception",
]);

export function normalizeSingleLicenseId(rawId) {
  if (!rawId || typeof rawId !== "string") return "NOASSERTION";
  const trimmed = rawId.trim();
  if (!trimmed) return "NOASSERTION";
  const upper = trimmed.toUpperCase();
  if (ALIAS_MAP.has(upper)) return ALIAS_MAP.get(upper);
  if (trimmed.endsWith("+") && trimmed.length > 1) {
    const base = trimmed.slice(0, -1);
    if (/^(?:A?GPL|LGPL)-[23]\.0$/i.test(base)) {
      return `${base.toUpperCase().replace("GPL", "GPL")}-or-later`;
    }
    return trimmed;
  }
  return trimmed;
}

export function extractSpdxFromLegacyValue(licenseField) {
  if (!licenseField) return "NOASSERTION";
  if (typeof licenseField === "string") {
    const s = licenseField.trim();
    if (!s) return "NOASSERTION";
    if (/^SEE LICENSE IN /i.test(s)) return s;
    const upper = s.toUpperCase();
    if (ALIAS_MAP.has(upper)) return ALIAS_MAP.get(upper);
    return s;
  }
  if (Array.isArray(licenseField)) {
    const parts = licenseField.map(extractSpdxFromLegacyValue).filter((x) => x && x !== "NOASSERTION");
    if (parts.length === 0) return "NOASSERTION";
    return parts.length === 1 ? parts[0] : `(${parts.join(" OR ")})`;
  }
  if (typeof licenseField === "object" && licenseField.type) {
    return extractSpdxFromLegacyValue(licenseField.type);
  }
  return "NOASSERTION";
}

function tokenizeSpdx(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (ch === "/") {
      // Legacy npm slash syntax: "MIT / Apache-2.0" behaves like OR
      tokens.push({ type: "OR", value: "OR" });
      i += 1;
      continue;
    }
    let j = i;
    while (j < expr.length && !/[\s()\/]/.test(expr[j])) j += 1;
    const word = expr.slice(i, j);
    const upper = word.toUpperCase();
    if (upper === "AND" || upper === "OR" || upper === "WITH") {
      tokens.push({ type: upper, value: upper });
    } else {
      tokens.push({ type: "ID", value: word });
    }
    i = j;
  }
  return tokens;
}

/**
 * Grammar:
 *   Expr := OrExpr
 *   OrExpr := AndExpr ( "OR" AndExpr )*
 *   AndExpr := Atom ( "AND" Atom )*
 *   Atom := "(" Expr ")" | Simple ( "WITH" Simple )?
 */
export function parseSpdxExpression(rawExpr) {
  const expr = String(rawExpr || "").trim();
  if (!expr || expr === "NOASSERTION" || expr === "NONE") {
    return { type: "LICENSE", id: expr || "NOASSERTION", exception: null };
  }
  if (/^SEE LICENSE IN /i.test(expr) || /^CUSTOM/i.test(expr)) {
    return { type: "LICENSE", id: expr, exception: null };
  }

  const tokens = tokenizeSpdx(expr);
  if (tokens.length === 0) return { type: "LICENSE", id: "NOASSERTION", exception: null };
  let pos = 0;

  function peek() {
    return tokens[pos] || null;
  }
  function consume() {
    return tokens[pos++] || null;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === "OR") {
      consume();
      const right = parseAnd();
      left = { type: "OR", left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parseAtom();
    while (peek()?.type === "AND") {
      consume();
      const right = parseAtom();
      left = { type: "AND", left, right };
    }
    return left;
  }

  function parseAtom() {
    const tok = peek();
    if (!tok) return { type: "LICENSE", id: "NOASSERTION", exception: null };
    if (tok.type === "(") {
      consume();
      const inner = parseOr();
      if (peek()?.type === ")") consume();
      return inner;
    }
    if (tok.type === "ID") {
      // Handle multi-word legacy names like "Apache 2.0" only if exact match fails
      const first = consume().value;
      if (peek()?.type === "WITH") {
        consume();
        const excTok = consume();
        return {
          type: "LICENSE",
          id: normalizeSingleLicenseId(first),
          exception: excTok ? excTok.value : null,
        };
      }
      return { type: "LICENSE", id: normalizeSingleLicenseId(first), exception: null };
    }
    consume();
    return { type: "LICENSE", id: "NOASSERTION", exception: null };
  }

  const ast = parseOr();
  return ast;
}

export function classifyAtomicLicense(id, exception = null) {
  const norm = normalizeSingleLicenseId(id);
  if (norm === "UNLICENSED" || /^PROPRIETARY/i.test(norm)) {
    return { id: norm, exception, tier: "proprietary", severity: "HIGH", score: 25 };
  }
  if (norm === "NOASSERTION" || norm === "NONE" || /^SEE LICENSE IN /i.test(norm)) {
    return { id: norm, exception, tier: "unknown", severity: "MEDIUM", score: 50 };
  }
  if (PUBLIC_DOMAIN_IDS.has(norm)) {
    return { id: norm, exception, tier: "public-domain", severity: "OK", score: 100 };
  }
  if (PERMISSIVE_IDS.has(norm)) {
    return { id: norm, exception, tier: "permissive", severity: "OK", score: 100 };
  }
  if (WEAK_COPYLEFT_IDS.has(norm)) {
    return { id: norm, exception, tier: "weak-copyleft", severity: "LOW", score: 75 };
  }
  if (STRONG_COPYLEFT_IDS.has(norm)) {
    if (exception && LIBRARY_SAFE_EXCEPTIONS.has(exception)) {
      return {
        id: norm,
        exception,
        tier: "weak-copyleft",
        severity: "LOW",
        score: 78,
        note: `Exception '${exception}' mitigates static-linking copyleft propagation`,
      };
    }
    return { id: norm, exception, tier: "strong-copyleft", severity: "HIGH", score: 15 };
  }
  if (NETWORK_COPYLEFT_IDS.has(norm)) {
    return { id: norm, exception, tier: "network-copyleft", severity: "CRITICAL", score: 0 };
  }
  if (SOURCE_AVAILABLE_RESTRICTIVE_IDS.has(norm) || /NC/i.test(norm)) {
    return { id: norm, exception, tier: "source-available-restrictive", severity: "CRITICAL", score: 5 };
  }
  return { id: norm, exception, tier: "unknown", severity: "MEDIUM", score: 45 };
}

function isAtomicAllowed(classified, policy) {
  if (policy.strictAllowIds) {
    return policy.strictAllowIds.has(classified.id);
  }
  switch (classified.tier) {
    case "public-domain":
    case "permissive":
      return true;
    case "weak-copyleft":
      return Boolean(policy.allowWeakCopyleft);
    case "strong-copyleft":
      return Boolean(policy.allowStrongCopyleft);
    case "network-copyleft":
      return Boolean(policy.allowNetworkCopyleft);
    case "source-available-restrictive":
      return Boolean(policy.allowRestrictiveSourceAvailable);
    case "proprietary":
      return Boolean(policy.allowProprietary);
    default:
      return Boolean(policy.allowUnknown);
  }
}

export function evaluateSpdxAgainstPolicy(rawExpr, policyId = "commercial-permissive") {
  const POLICY_ALIASES = { "strict-mit-apache": "mit-apache-only", "allow-weak-copyleft": "weak-copyleft-ok" };
  const resolvedPolicyId = POLICY_ALIASES[policyId] || policyId;
  const policy = LICENSE_POLICIES[resolvedPolicyId] || LICENSE_POLICIES["commercial-permissive"];
  const ast = parseSpdxExpression(rawExpr);

  function solve(node) {
    if (node.type === "LICENSE") {
      const cls = classifyAtomicLicense(node.id, node.exception);
      const allowed = isAtomicAllowed(cls, policy);
      return {
        allowed,
        concluded: cls.exception ? `${cls.id} WITH ${cls.exception}` : cls.id,
        tier: cls.tier,
        severity: allowed ? "OK" : cls.severity,
        leaves: [cls],
        reasons: allowed ? [] : [`${cls.id}${cls.exception ? ` WITH ${cls.exception}` : ""} (${cls.tier}) violates policy '${policy.id}'`],
      };
    }
    if (node.type === "OR") {
      const l = solve(node.left);
      const r = solve(node.right);
      if (l.allowed && r.allowed) {
        return l.leaves[0]?.score >= r.leaves[0]?.score
          ? { ...l, leaves: [...l.leaves, ...r.leaves] }
          : { ...r, leaves: [...l.leaves, ...r.leaves] };
      }
      if (l.allowed) return { ...l, leaves: [...l.leaves, ...r.leaves] };
      if (r.allowed) return { ...r, leaves: [...l.leaves, ...r.leaves] };
      return {
        allowed: false,
        concluded: `${l.concluded} OR ${r.concluded}`,
        tier: l.tier,
        severity: pickWorstSeverity(l.severity, r.severity),
        leaves: [...l.leaves, ...r.leaves],
        reasons: [...l.reasons, ...r.reasons],
      };
    }
    // AND: every branch must be satisfied simultaneously
    const l = solve(node.left);
    const r = solve(node.right);
    const allowed = l.allowed && r.allowed;
    return {
      allowed,
      concluded: `${l.concluded} AND ${r.concluded}`,
      tier: pickWorstTier(l.tier, r.tier),
      severity: allowed ? "OK" : pickWorstSeverity(l.severity, r.severity),
      leaves: [...l.leaves, ...r.leaves],
      reasons: [...l.reasons, ...r.reasons],
    };
  }

  return solve(ast);
}

const SEVERITY_RANK = { OK: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const TIER_RANK = {
  "public-domain": 0,
  permissive: 1,
  "weak-copyleft": 2,
  unknown: 3,
  proprietary: 4,
  "strong-copyleft": 5,
  "source-available-restrictive": 6,
  "network-copyleft": 7,
};

function pickWorstSeverity(a, b) {
  return (SEVERITY_RANK[a] ?? 0) >= (SEVERITY_RANK[b] ?? 0) ? a : b;
}

function pickWorstTier(a, b) {
  return (TIER_RANK[a] ?? 0) >= (TIER_RANK[b] ?? 0) ? a : b;
}

export function detectLicenseConflicts(packages) {
  const conflicts = [];
  const usedIds = new Map();
  for (const pkg of packages) {
    const evalRes = pkg.evaluation;
    const leaves = evalRes?.leaves || [];
    // Only consider chosen/active licenses when disallowed or sole branch
    for (const leaf of leaves) {
      if (!usedIds.has(leaf.id)) usedIds.set(leaf.id, []);
      usedIds.get(leaf.id).push(`${pkg.name}@${pkg.version}`);
    }
  }

  const hasApache2 = usedIds.has("Apache-2.0");
  const hasGpl2Only = usedIds.has("GPL-2.0-only");
  if (hasApache2 && hasGpl2Only) {
    conflicts.push({
      id: "APACHE2_GPL2_INCOMPATIBLE",
      severity: "CRITICAL",
      licenses: ["Apache-2.0", "GPL-2.0-only"],
      packages: [
        ...usedIds.get("Apache-2.0").slice(0, 3),
        ...usedIds.get("GPL-2.0-only").slice(0, 3),
      ],
      summary: "Apache-2.0 patent termination/indemnity clauses are legally incompatible with GPL-2.0-only.",
    });
  }

  const hasAgpl = [...usedIds.keys()].some((id) => NETWORK_COPYLEFT_IDS.has(id));
  if (hasAgpl) {
    const agplPkgs = [...usedIds.entries()]
      .filter(([id]) => NETWORK_COPYLEFT_IDS.has(id))
      .flatMap(([, pkgs]) => pkgs);
    conflicts.push({
      id: "NETWORK_COPYLEFT_TRIGGER",
      severity: "CRITICAL",
      licenses: [...usedIds.keys()].filter((id) => NETWORK_COPYLEFT_IDS.has(id)),
      packages: agplPkgs.slice(0, 6),
      summary: "Network copyleft (AGPL/SSPL) forces SaaS/network server source disclosure unless isolated or replaced.",
    });
  }

  return conflicts;
}
