/**
 * Deterministic regex extractor and structural ReDoS analyzer for JS/TS and Python source files.
 */
import path from "node:path";

const JS_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]);
const PY_EXTS = new Set([".py"]);

export function isSupportedRegexSource(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  const norm = filePath.replace(/\\/g, "/");
  if (norm.includes("/node_modules/") || norm.includes("/.git/") || norm.includes("/dist/")) return false;
  const ext = path.extname(norm).toLowerCase();
  return JS_EXTS.has(ext) || PY_EXTS.has(ext);
}

const REGEX_PREV_TOKENS = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "~", "^", "<", ">",
  "return", "case", "throw", "in", "of", "typeof", "void", "delete", "await", "yield", "=>",
]);

function isRegexStartContext(prevToken) {
  if (!prevToken) return true;
  if (REGEX_PREV_TOKENS.has(prevToken)) return true;
  return false;
}

function unescapeJsStringLiteral(raw, quote) {
  if (quote === "`" && raw.includes("${")) return null;
  try {
    if (quote === "'") {
      return raw.replace(/\\(.)/g, (_, ch) => {
        if (ch === "n") return "\n";
        if (ch === "r") return "\r";
        if (ch === "t") return "\t";
        if (ch === "\\") return "\\";
        if (ch === "'") return "'";
        return `\\${ch}`;
      });
    }
    return JSON.parse(`"${raw.replace(/\\'/g, "'")}"`);
  } catch {
    return raw.replace(/\\\\/g, "\\");
  }
}

function extractJsRegexes(filePath, content) {
  const results = [];
  const src = String(content || "");
  const len = src.length;
  let i = 0;
  let line = 1;
  let prevToken = "";

  const pushMatch = (pattern, flags, matchLine) => {
    if (!pattern) return;
    results.push({ filePath, line: matchLine, pattern, flags: flags || "", language: "js" });
  };

  while (i < len) {
    const ch = src[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Single-line comment
    if (ch === "/" && src[i + 1] === "/") {
      while (i < len && src[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    // String literals
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "\n") line += 1;
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      prevToken = "STR";
      continue;
    }
    // Regex literal vs division operator
    if (ch === "/" && isRegexStartContext(prevToken)) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let valid = true;
      while (j < len) {
        const c = src[j];
        if (c === "\n" || c === "\r") {
          valid = false;
          break;
        }
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[" && !inClass) {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (c === "/" && !inClass) break;
        j += 1;
      }
      if (valid && j < len && src[j] === "/" && j > i + 1) {
        const pattern = src.slice(i + 1, j);
        let k = j + 1;
        while (k < len && /[a-z]/i.test(src[k])) k += 1;
        const flags = src.slice(j + 1, k);
        if (/^[gimsuydv]*$/.test(flags)) {
          try {
            new RegExp(pattern, flags);
            pushMatch(pattern, flags, startLine);
            i = k;
            prevToken = "REGEX";
            continue;
          } catch {
            /* not a valid regex literal, treat as division */
          }
        }
      }
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
      const ident = src.slice(i, j);
      if (ident === "RegExp") {
        const slice = src.slice(j, j + 300);
        const m = /^\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\r\n])+)\1(?:\s*,\s*(['"])([gimsuydv]*)\3)?/.exec(slice);
        if (m) {
          const decoded = unescapeJsStringLiteral(m[2], m[1]);
          if (decoded) {
            try {
              new RegExp(decoded, m[4] || "");
              pushMatch(decoded, m[4] || "", line);
            } catch {
              /* ignore invalid dynamic regexp */
            }
          }
        }
      }
      prevToken = ident;
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9._a-fA-FxXoObBn]/.test(src[j])) j += 1;
      prevToken = "NUM";
      i = j;
      continue;
    }

    if (src.startsWith("=>", i)) {
      prevToken = "=>";
      i += 2;
      continue;
    }

    prevToken = ch;
    i += 1;
  }

  return results;
}

function extractPythonRegexes(filePath, content) {
  const results = [];
  const lines = String(content || "").split(/\r?\n/);
  const pyRx = /\bre\.(?:compile|search|match|fullmatch|sub|findall|finditer|split)\(\s*(?:r?("""|'''|"|')((?:\\.|(?!\1).)+?)\1)/g;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    pyRx.lastIndex = 0;
    let m;
    while ((m = pyRx.exec(raw)) !== null) {
      const pattern = m[2];
      if (pattern) {
        results.push({ filePath, line: idx + 1, pattern, flags: "", language: "python" });
      }
    }
  }
  return results;
}

export function extractRegexesFromSource(filePath, content) {
  const ext = path.extname(filePath || "").toLowerCase();
  if (PY_EXTS.has(ext)) return extractPythonRegexes(filePath, content);
  if (JS_EXTS.has(ext)) return extractJsRegexes(filePath, content);
  return [];
}

function readQuantifierAt(pattern, pos) {
  if (pos >= pattern.length) return null;
  const ch = pattern[pos];
  if (ch === "+" || ch === "*") {
    const lazyOrPossessive = pattern[pos + 1] === "?" || pattern[pos + 1] === "+" ? 1 : 0;
    return { unbounded: true, token: pattern.slice(pos, pos + 1 + lazyOrPossessive), end: pos + 1 + lazyOrPossessive };
  }
  if (ch === "?") {
    return { unbounded: false, token: "?", end: pos + 1 };
  }
  if (ch === "{") {
    const m = /^\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}/.exec(pattern.slice(pos));
    if (m) {
      const hasComma = pattern.slice(pos, pos + m[0].length).includes(",");
      const maxVal = m[2];
      const unbounded = hasComma && (!maxVal || Number(maxVal) >= 20);
      const lazy = pattern[pos + m[0].length] === "?" ? 1 : 0;
      return { unbounded, token: pattern.slice(pos, pos + m[0].length + lazy), end: pos + m[0].length + lazy };
    }
  }
  return null;
}

function tokenizeTopLevelPattern(pattern) {
  // Strip inline comments or anchors while parsing top-level tokens & balanced group spans
  const groups = [];
  const stack = [];
  let inClass = false;
  let topBranches = [[]];
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      const tok = pattern.slice(i, i + 2);
      const isBackref = /^\\[1-9]$/.test(tok);
      const q = readQuantifierAt(pattern, i + 2);
      const item = { type: isBackref ? "backref" : "atom", text: tok, quantified: Boolean(q?.unbounded), start: i, end: q ? q.end : i + 2 };
      if (stack.length > 0) stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1].push(item);
      else topBranches[topBranches.length - 1].push(item);
      i = item.end;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      const start = i;
      i += 1;
      while (i < pattern.length) {
        if (pattern[i] === "\\") { i += 2; continue; }
        if (pattern[i] === "]") { i += 1; break; }
        i += 1;
      }
      inClass = false;
      const q = readQuantifierAt(pattern, i);
      const item = { type: "class", text: pattern.slice(start, i), quantified: Boolean(q?.unbounded), start, end: q ? q.end : i };
      if (stack.length > 0) stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1].push(item);
      else topBranches[topBranches.length - 1].push(item);
      i = item.end;
      continue;
    }
    if (ch === "(") {
      let bodyStart = i + 1;
      let isLookaround = false;
      if (pattern.startsWith("?:", bodyStart)) bodyStart += 2;
      else if (/^\?(?:=|!|<=|<!)/.test(pattern.slice(bodyStart))) {
        isLookaround = true;
      } else if (pattern.startsWith("?<", bodyStart)) {
        const gt = pattern.indexOf(">", bodyStart + 2);
        if (gt !== -1) bodyStart = gt + 1;
      }
      stack.push({ start: i, bodyStart, isLookaround, branches: [[]], hasInnerQuantifier: false });
      i = bodyStart;
      continue;
    }
    if (ch === ")" && stack.length > 0) {
      const grp = stack.pop();
      const q = readQuantifierAt(pattern, i + 1);
      const outerUnbounded = Boolean(q?.unbounded);
      const end = q ? q.end : i + 1;
      const body = pattern.slice(grp.bodyStart, i);
      const innerQuantified = grp.hasInnerQuantifier || grp.branches.some((br) => br.some((it) => it.quantified));
      const record = {
        body,
        full: pattern.slice(grp.start, end),
        branches: grp.branches,
        outerUnbounded,
        innerQuantified,
        isLookaround: grp.isLookaround,
      };
      groups.push(record);
      const item = { type: "group", text: record.full, group: record, quantified: outerUnbounded, start: grp.start, end };
      if (stack.length > 0) {
        if (outerUnbounded || innerQuantified) stack[stack.length - 1].hasInnerQuantifier = true;
        stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1].push(item);
      } else {
        topBranches[topBranches.length - 1].push(item);
      }
      i = end;
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1].branches.push([]);
      else topBranches.push([]);
      i += 1;
      continue;
    }

    const q = readQuantifierAt(pattern, i + 1);
    const item = { type: ch === "." ? "wildcard" : "atom", text: ch, quantified: Boolean(q?.unbounded), start: i, end: q ? q.end : i + 1 };
    if (stack.length > 0) {
      if (item.quantified) stack[stack.length - 1].hasInnerQuantifier = true;
      stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1].push(item);
    } else {
      topBranches[topBranches.length - 1].push(item);
    }
    i = item.end;
  }

  return { groups, topBranches };
}

function classifyCharBucket(tokenText) {
  if (!tokenText) return "unknown";
  if (tokenText === "." || tokenText === "\\s" || tokenText === "\\S") return "any";
  if (tokenText.includes("\\w")) return "word";
  if (tokenText.includes("\\d")) return "digit";
  if (/^\[.*(?:a-z|A-Z|\\w)/.test(tokenText)) return "word";
  if (/^\[.*0-9/.test(tokenText)) return "digit";
  if (/^\[.*\^/.test(tokenText)) return "negated";
  if (/^[a-zA-Z0-9_]$/.test(tokenText)) return "word";
  return tokenText;
}

function branchesOverlap(branches) {
  if (!Array.isArray(branches) || branches.length < 2) return false;
  const branchText = branches.map((br) => br.map((t) => t.text.replace(/[+*?{}0-9,]+$/, "")).join(""));
  for (let i = 0; i < branchText.length; i += 1) {
    for (let j = i + 1; j < branchText.length; j += 1) {
      const a = branchText[i];
      const b = branchText[j];
      if (!a || !b) continue;
      if (a.startsWith(b) || b.startsWith(a)) return true;
      const ba = classifyCharBucket(branches[i][0]?.text);
      const bb = classifyCharBucket(branches[j][0]?.text);
      if (ba === bb || ba === "any" || bb === "any" || (ba === "word" && bb === "digit") || (ba === "digit" && bb === "word")) {
        return true;
      }
    }
  }
  return false;
}

export function analyzeRegexStructure(pattern, flags = "") {
  const { groups, topBranches } = tokenizeTopLevelPattern(String(pattern || ""));
  const findings = [];

  for (const grp of groups) {
    if (grp.isLookaround) continue;
    if (grp.outerUnbounded && grp.innerQuantified) {
      findings.push({
        kind: "nested_quantifier",
        severity: "critical",
        fragment: grp.full,
        reason: `Nested unbounded quantifier inside "${grp.full}" can trigger exponential backtracking.`,
      });
    } else if (grp.outerUnbounded && branchesOverlap(grp.branches)) {
      findings.push({
        kind: "ambiguous_alternation_loop",
        severity: "high",
        fragment: grp.full,
        reason: `Overlapping alternation inside quantified group "${grp.full}" permits multiple match partitions.`,
      });
    }
  }

  const checkSequence = (seq) => {
    for (let i = 0; i < seq.length; i += 1) {
      const cur = seq[i];
      if (cur.type === "backref" && cur.quantified) {
        findings.push({
          kind: "backreference_quantifier",
          severity: "high",
          fragment: cur.text,
          reason: `Quantified backreference "${cur.text}" exhibits exponential matching behavior on long inputs.`,
        });
      }
      if (!cur.quantified) continue;
      // Look ahead within short span for another unbounded quantifier sharing wildcard/overlapping chars
      for (let j = i + 1; j < Math.min(seq.length, i + 4); j += 1) {
        const nxt = seq[j];
        if (!nxt.quantified) continue;
        const b1 = classifyCharBucket(cur.text);
        const b2 = classifyCharBucket(nxt.text);
        if (b1 === "any" || b2 === "any" || (b1 === b2 && b1 !== "negated")) {
          const span = seq.slice(i, j + 1).map((x) => x.text).join("");
          findings.push({
            kind: "overlapping_adjacent_quantifiers",
            severity: "medium",
            fragment: span,
            reason: `Overlapping adjacent quantifiers in "${span}" can cause quadratic or super-linear backtracking.`,
          });
          break;
        }
      }
    }
  };

  topBranches.forEach(checkSequence);
  groups.forEach((g) => g.branches.forEach(checkSequence));

  const severityRank = { critical: 4, high: 3, medium: 2, low: 1, safe: 0 };
  let topSeverity = "safe";
  for (const f of findings) {
    if (severityRank[f.severity] > severityRank[topSeverity]) topSeverity = f.severity;
  }

  // Deduplicate identical kind+fragment
  const unique = [];
  const seen = new Set();
  for (const f of findings) {
    const key = `${f.kind}:${f.fragment}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(f);
    }
  }

  return {
    pattern,
    flags,
    risk: topSeverity,
    findings: unique,
    attackVector: synthesizeAttackPump(pattern),
  };
}

export function synthesizeAttackPump(pattern) {
  const p = String(pattern || "");
  let pump = "a";
  let prefix = "";
  if (/\\d|\[0-9/.test(p) && !/\[a-z|\\w/i.test(p)) {
    pump = "1";
  } else if (/\\s/.test(p) && !/\\w|\[a-z/i.test(p)) {
    pump = " ";
  } else if (/@/.test(p)) {
    prefix = "user@";
    pump = "a";
  }
  const failSuffix = "!\u0000";
  return { prefix, pump, failSuffix };
}
