// Deterministic SemVer range resolver (npm) + PEP 508 / PEP 440 / TOML helper (Python & PEP 723)

export function parseSemver(verStr) {
  if (typeof verStr !== 'string') return null;
  const s = verStr.trim().replace(/^[=v]+/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    raw: s,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
  };
}

export function compareSemver(a, b) {
  const pa = typeof a === 'object' && a ? a : parseSemver(a);
  const pb = typeof b === 'object' && b ? b : parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1; // normal > prerelease
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const xa = pa.prerelease[i];
    const xb = pb.prerelease[i];
    if (xa === xb) continue;
    const na = typeof xa === 'number';
    const nb = typeof xb === 'number';
    if (na && nb) return xa - xb;
    if (na) return -1;
    if (nb) return 1;
    return xa < xb ? -1 : 1;
  }
  return 0;
}

function parsePartial(partStr) {
  const s = partStr.trim().replace(/^[=v]+/i, '');
  if (!s || s === '*' || s.toLowerCase() === 'x') {
    return { major: null, minor: null, patch: null, prerelease: [] };
  }
  const [core, ...rest] = s.split('-');
  const preRaw = rest.join('-').split('+')[0];
  const coreClean = core.split('+')[0];
  const segs = coreClean.split('.');
  const toNum = (v) => (!v || v === '*' || v.toLowerCase() === 'x' ? null : /^\d+$/.test(v) ? Number(v) : NaN);
  const major = toNum(segs[0]);
  const minor = segs.length > 1 ? toNum(segs[1]) : null;
  const patch = segs.length > 2 ? toNum(segs[2]) : null;
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) return null;
  const prerelease = preRaw ? preRaw.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { major, minor, patch, prerelease };
}

function expandComparatorToken(token) {
  const t = token.trim();
  if (!t || t === '*' || t === 'x' || t === 'X') return [{ op: '>=', ver: parseSemver('0.0.0') }];

  // Caret ^
  if (t.startsWith('^')) {
    const p = parsePartial(t.slice(1));
    if (!p || p.major === null) return [{ op: '>=', ver: parseSemver('0.0.0') }];
    const minVer = {
      major: p.major,
      minor: p.minor ?? 0,
      patch: p.patch ?? 0,
      prerelease: p.prerelease
    };
    let maxVer;
    if (p.major > 0) {
      maxVer = { major: p.major + 1, minor: 0, patch: 0, prerelease: [0] };
    } else if (p.minor !== null && p.minor > 0) {
      maxVer = { major: 0, minor: p.minor + 1, patch: 0, prerelease: [0] };
    } else if (p.minor !== null && p.patch !== null) {
      maxVer = { major: 0, minor: 0, patch: p.patch + 1, prerelease: [0] };
    } else if (p.minor !== null) {
      maxVer = { major: 0, minor: 1, patch: 0, prerelease: [0] };
    } else {
      maxVer = { major: 1, minor: 0, patch: 0, prerelease: [0] };
    }
    return [
      { op: '>=', ver: minVer },
      { op: '<', ver: maxVer }
    ];
  }

  // Tilde ~
  if (t.startsWith('~')) {
    const p = parsePartial(t.slice(1));
    if (!p || p.major === null) return [{ op: '>=', ver: parseSemver('0.0.0') }];
    const minVer = {
      major: p.major,
      minor: p.minor ?? 0,
      patch: p.patch ?? 0,
      prerelease: p.prerelease
    };
    const maxVer =
      p.minor !== null
        ? { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [0] }
        : { major: p.major + 1, minor: 0, patch: 0, prerelease: [0] };
    return [
      { op: '>=', ver: minVer },
      { op: '<', ver: maxVer }
    ];
  }

  // Operator >=, <=, >, <, =
  const m = t.match(/^(>=|<=|>|<|=)\s*(.+)$/);
  if (m) {
    const op = m[1];
    const p = parsePartial(m[2]);
    if (!p) return null;
    if (p.major === null) return [{ op: '>=', ver: parseSemver('0.0.0') }];
    if (op === '=') {
      return expandComparatorToken(m[2]);
    }
    if (op === '>=' || op === '<') {
      const v = {
        major: p.major,
        minor: p.minor ?? 0,
        patch: p.patch ?? 0,
        prerelease: op === '<' && p.prerelease.length === 0 && (p.minor === null || p.patch === null) ? [0] : p.prerelease
      };
      return [{ op, ver: v }];
    }
    if (op === '>') {
      if (p.minor === null) {
        return [{ op: '>=', ver: { major: p.major + 1, minor: 0, patch: 0, prerelease: [] } }];
      }
      if (p.patch === null) {
        return [{ op: '>=', ver: { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [] } }];
      }
      return [{ op: '>', ver: { major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease } }];
    }
    if (op === '<=') {
      if (p.minor === null) {
        return [{ op: '<', ver: { major: p.major + 1, minor: 0, patch: 0, prerelease: [0] } }];
      }
      if (p.patch === null) {
        return [{ op: '<', ver: { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [0] } }];
      }
      return [{ op: '<=', ver: { major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease } }];
    }
  }

  // Exact or X-range like 1.x or 1.2.* or 1.2.3
  const p = parsePartial(t);
  if (!p) return null;
  if (p.major === null) return [{ op: '>=', ver: parseSemver('0.0.0') }];
  if (p.minor === null) {
    return [
      { op: '>=', ver: { major: p.major, minor: 0, patch: 0, prerelease: [] } },
      { op: '<', ver: { major: p.major + 1, minor: 0, patch: 0, prerelease: [0] } }
    ];
  }
  if (p.patch === null) {
    return [
      { op: '>=', ver: { major: p.major, minor: p.minor, patch: 0, prerelease: [] } },
      { op: '<', ver: { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [0] } }
    ];
  }
  return [{ op: '=', ver: { major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease } }];
}

function satisfiesClause(verObj, clauseStr) {
  let normalized = clauseStr
    .trim()
    .replace(/([><=~^])\s+(\d)/g, '$1$2')
    .replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2');
  if (!normalized) return true;
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const comps = [];
  for (const tok of tokens) {
    const expanded = expandComparatorToken(tok);
    if (!expanded) return false;
    comps.push(...expanded);
  }
  // npm prerelease rule: a prerelease version only satisfies a comparator set if at least one comparator in the set has same major.minor.patch with a prerelease tag
  if (verObj.prerelease.length > 0) {
    const allowsPre = comps.some(
      (c) =>
        c.ver &&
        c.ver.prerelease &&
        c.ver.prerelease.length > 0 &&
        !(c.ver.prerelease.length === 1 && c.ver.prerelease[0] === 0 && c.op === '<') &&
        c.ver.major === verObj.major &&
        c.ver.minor === verObj.minor &&
        c.ver.patch === verObj.patch
    );
    if (!allowsPre) return false;
  }
  for (const c of comps) {
    const cmp = compareSemver(verObj, c.ver);
    if (c.op === '=' && cmp !== 0) return false;
    if (c.op === '>' && !(cmp > 0)) return false;
    if (c.op === '>=' && !(cmp >= 0)) return false;
    if (c.op === '<' && !(cmp < 0)) return false;
    if (c.op === '<=' && !(cmp <= 0)) return false;
  }
  return true;
}

export function satisfiesSemver(version, range) {
  const verObj = typeof version === 'object' ? version : parseSemver(version);
  if (!verObj) return false;
  if (!range || range === '*' || range === 'latest') return verObj.prerelease.length === 0;
  const clauses = String(range).split('||');
  return clauses.some((cl) => satisfiesClause(verObj, cl));
}

export function resolveNpmVersionFromPackument(packument, spec = 'latest') {
  const versionsObj = packument?.versions || {};
  const allVersions = Object.keys(versionsObj);
  if (allVersions.length === 0) return null;
  const distTags = packument?.['dist-tags'] || {};

  const cleanSpec = (spec || 'latest').trim();
  if (distTags[cleanSpec] && versionsObj[distTags[cleanSpec]]) {
    return distTags[cleanSpec];
  }
  if (versionsObj[cleanSpec]) {
    return cleanSpec;
  }

  // Handle workspace:* / workspace:^1.0.0
  let effectiveSpec = cleanSpec;
  if (effectiveSpec.startsWith('workspace:')) {
    const inner = effectiveSpec.slice('workspace:'.length).trim();
    if (!inner || inner === '*' || inner === '^' || inner === '~') {
      if (distTags.latest && versionsObj[distTags.latest]) return distTags.latest;
      effectiveSpec = '*';
    } else {
      effectiveSpec = inner;
    }
  }

  const parsed = allVersions
    .map((v) => parseSemver(v))
    .filter(Boolean)
    .sort((a, b) => compareSemver(b, a)); // descending

  // Prefer latest dist-tag if it satisfies the range! (matches npm default behavior)
  if (distTags.latest && versionsObj[distTags.latest]) {
    const latestParsed = parseSemver(distTags.latest);
    if (latestParsed && satisfiesSemver(latestParsed, effectiveSpec)) {
      return distTags.latest;
    }
  }

  for (const pv of parsed) {
    if (satisfiesSemver(pv, effectiveSpec)) {
      return pv.raw;
    }
  }
  // Fallback if all versions are prereleases (like 0.4.0-rc.1 when spec is * or ^0.4.0)
  if (distTags.latest && versionsObj[distTags.latest]) return distTags.latest;
  return parsed[0]?.raw || allVersions[allVersions.length - 1];
}

// Parse npm package spec like "@deepseek-ai/dsh-session@0.4.0-rc.1" or "pathe@^1.0.0" or "pathe"
export function splitNpmSpec(rawSpec) {
  const s = String(rawSpec).trim();
  if (s.startsWith('@')) {
    const idx = s.indexOf('@', 1);
    if (idx === -1) return { name: s, versionSpec: 'latest' };
    return { name: s.slice(0, idx), versionSpec: s.slice(idx + 1) || 'latest' };
  }
  const idx = s.indexOf('@');
  if (idx === -1) return { name: s, versionSpec: 'latest' };
  return { name: s.slice(0, idx), versionSpec: s.slice(idx + 1) || 'latest' };
}

// Normalize PyPI package name according to PEP 503
export function normalizePyPIName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-');
}

// Parse PEP 508 dependency specification: e.g. 'pymupdf[extra]>=1.24.0; sys_platform == "linux"'
export function parsePep508(depLine) {
  let line = String(depLine || '').trim();
  if (!line || line.startsWith('#') || line.startsWith('-')) return null;
  // Strip inline comment (outside quotes)
  line = line.replace(/\s+#.*$/, '').trim();
  if (!line) return null;

  const semiIdx = line.indexOf(';');
  const reqPart = (semiIdx === -1 ? line : line.slice(0, semiIdx)).trim();
  const markerPart = semiIdx === -1 ? '' : line.slice(semiIdx + 1).trim();

  // Direct URL reference: pkg @ https://...
  const atMatch = reqPart.match(/^([A-Za-z0-9_.-]+)(?:\[([^\]]+)\])?\s*@\s*(.+)$/);
  if (atMatch) {
    return {
      name: atMatch[1],
      normalizedName: normalizePyPIName(atMatch[1]),
      extras: atMatch[2] ? atMatch[2].split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) : [],
      versionSpec: '',
      directUrl: atMatch[3].trim(),
      marker: markerPart
    };
  }

  const m = reqPart.match(/^([A-Za-z0-9_.-]+)(?:\[([^\]]+)\])?\s*(.*)$/);
  if (!m) return null;
  const name = m[1];
  if (name.toLowerCase() === 'python') return null;
  return {
    name,
    normalizedName: normalizePyPIName(name),
    extras: m[2] ? m[2].split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) : [],
    versionSpec: (m[3] || '').replace(/^\((.*)\)$/, '$1').trim(),
    directUrl: null,
    marker: markerPart
  };
}

// Evaluate PEP 508 environment marker for target SSP Linux x86_64/arm64 Python 3.11 runtime
export function evaluatePep508MarkerForLinux(marker, activeExtras = new Set()) {
  if (!marker || !marker.trim()) return { appliesOnLinux: true, platformRestrictedTo: null };
  const m = marker.trim();

  // Check `extra == "..."`
  const extraMatches = [...m.matchAll(/extra\s*==\s*['"]([^'"]+)['"]/g)];
  if (extraMatches.length > 0) {
    const anyActive = extraMatches.some((em) => activeExtras.has(em[1].toLowerCase()));
    if (!anyActive) {
      return { appliesOnLinux: false, skippedExtra: extraMatches.map((e) => e[1]).join(',') };
    }
  }

  // Evaluate common PEP 508 variables against Linux Python 3.11 environment
  const env = {
    sys_platform: 'linux',
    platform_system: 'Linux',
    os_name: 'posix',
    platform_python_implementation: 'CPython',
    implementation_name: 'cpython',
    python_version: '3.11',
    python_full_version: '3.11.9'
  };

  // Detect explicit win32/darwin only markers
  let expr = m;
  expr = expr.replace(/\bnot\s+in\b/g, 'NOT_IN').replace(/\bin\b/g, 'IN');

  // Simple deterministic clause evaluator for `and` / `or`
  const evalAtom = (atomStr) => {
    const a = atomStr.trim().replace(/^\(+|\)+$/g, '').trim();
    const cmp = a.match(/^([a-z_]+)\s*(==|!=|<=|>=|<|>|IN|NOT_IN)\s*['"]([^'"]+)['"]$/i);
    const cmpRev = !cmp ? a.match(/^['"]([^'"]+)['"]\s*(==|!=|IN|NOT_IN)\s*([a-z_]+)$/i) : null;
    if (!cmp && !cmpRev) return true; // conservative: assume applies if complex
    const varName = cmp ? cmp[1] : cmpRev[3];
    const op = (cmp ? cmp[2] : cmpRev[2]).toUpperCase();
    const val = cmp ? cmp[3] : cmpRev[1];

    if (varName === 'extra') {
      if (op === '==') return activeExtras.has(val.toLowerCase());
      if (op === '!=') return !activeExtras.has(val.toLowerCase());
      return false;
    }
    if (varName === 'platform_machine') {
      // Must work on x86_64 or aarch64
      if (op === '==') return val === 'x86_64' || val === 'aarch64' || val === 'arm64';
      if (op === '!=') return true;
      return true;
    }
    if (!(varName in env)) return true;
    const actual = env[varName];
    if (varName === 'python_version' || varName === 'python_full_version') {
      const cmpVer = compareDottedNumbers(actual, val);
      if (op === '==') return cmpVer === 0;
      if (op === '!=') return cmpVer !== 0;
      if (op === '<') return cmpVer < 0;
      if (op === '<=') return cmpVer <= 0;
      if (op === '>') return cmpVer > 0;
      if (op === '>=') return cmpVer >= 0;
    }
    if (op === '==') return actual === val;
    if (op === '!=') return actual !== val;
    if (op === 'IN') return cmp ? val.includes(actual) : actual.includes(val);
    if (op === 'NOT_IN') return cmp ? !val.includes(actual) : !actual.includes(val);
    return true;
  };

  const orParts = expr.split(/\bor\b/i);
  const result = orParts.some((orClause) => {
    const andParts = orClause.split(/\band\b/i);
    return andParts.every(evalAtom);
  });

  return { appliesOnLinux: result };
}

function compareDottedNumbers(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const xa = pa[i] || 0;
    const xb = pb[i] || 0;
    if (xa !== xb) return xa - xb;
  }
  return 0;
}

// Quote-aware & comment-aware bracketed string array extractor for TOML (pyproject.toml, PEP 723) and Python (setup.py)
export function extractAssignedStringArrays(text, keyBeforeBracketRegex) {
  const results = [];
  const src = String(text || '');
  const re = new RegExp(keyBeforeBracketRegex.source, keyBeforeBracketRegex.flags.includes('g') ? keyBeforeBracketRegex.flags : `${keyBeforeBracketRegex.flags}g`);

  for (const match of src.matchAll(re)) {
    let i = match.index + match[0].length; // right after opening '['
    let depth = 1;

    while (i < src.length && depth > 0) {
      const ch = src[i];

      // Skip `# ...` line comments outside quotes
      if (ch === '#') {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }

      // Handle single or triple quoted string literals
      if (ch === '"' || ch === "'") {
        const isTriple = src.slice(i, i + 3) === ch.repeat(3);
        const delim = isTriple ? ch.repeat(3) : ch;
        i += delim.length;
        let buf = '';
        while (i < src.length) {
          if (!isTriple && src[i] === '\\' && ch === '"') {
            buf += src[i + 1] ?? '';
            i += 2;
            continue;
          }
          if (src.slice(i, i + delim.length) === delim) {
            i += delim.length;
            break;
          }
          buf += src[i++];
        }
        if (depth === 1 && buf.trim()) {
          results.push(buf.trim());
        }
        continue;
      }

      if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth--;
        if (depth === 0) break;
      }
      i++;
    }
  }
  return results;
}

// Lightweight TOML extractor for pyproject.toml & PEP 723 `# /// script` dependencies
export function extractDepsFromToml(tomlText) {
  const deps = [];
  const src = String(tomlText || '');
  const lines = src.split(/\r?\n/);
  let currentSection = '';

  // Strip comments outside quotes helper
  const stripTomlComment = (s) => {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && s[i - 1] !== '\\') inDouble = !inDouble;
      else if (ch === '#' && !inSingle && !inDouble) return s.slice(0, i);
    }
    return s;
  };

  // 1. Top-level or [project] `dependencies = [ ... ]` (PEP 621 & PEP 723) — quote-aware so `pkg[extra]` never truncates!
  deps.push(...extractAssignedStringArrays(src, /(?:^|\n)[ \t]*dependencies[ \t]*=[ \t]*\[/g));

  // 2. Section-by-section scan for [tool.poetry.dependencies] or [packages] (Pipfile)
  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      currentSection = sec[1].trim().toLowerCase();
      continue;
    }
    if (
      currentSection === 'tool.poetry.dependencies' ||
      currentSection === 'packages' ||
      currentSection === 'project.dependencies'
    ) {
      const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
      if (kv) {
        const pkg = kv[1].trim();
        if (pkg.toLowerCase() === 'python') continue;
        const rhs = kv[2].trim();
        // Skip if optional = true in inline table
        if (/optional\s*=\s*true/i.test(rhs)) continue;
        const extrasMatch = rhs.match(/extras\s*=\s*\[([^\]]+)\]/);
        const extrasSuffix = extrasMatch
          ? `[${[...extrasMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]).join(',')}]`
          : '';
        const verFieldMatch = rhs.match(/version\s*=\s*['"]([^'"]+)['"]/);
        const directVerMatch = rhs.match(/^['"]([^'"]+)['"]/);
        const verRaw = verFieldMatch?.[1] || directVerMatch?.[1] || null;
        if (verRaw && verRaw !== '*') {
          if (verRaw.startsWith('^') || verRaw.startsWith('~')) {
            deps.push(`${pkg}${extrasSuffix}>=${verRaw.slice(1)}`);
          } else if (/^[><=!]/.test(verRaw)) {
            deps.push(`${pkg}${extrasSuffix}${verRaw}`);
          } else {
            deps.push(`${pkg}${extrasSuffix}==${verRaw}`);
          }
        } else {
          deps.push(`${pkg}${extrasSuffix}`);
        }
      }
    }
  }

  return deps;
}
