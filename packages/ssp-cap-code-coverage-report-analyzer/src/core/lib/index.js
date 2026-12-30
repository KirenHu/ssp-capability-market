// Deterministic multi-format code coverage report analyzer (zero external deps).
// Parses LCOV / Cobertura XML / Istanbul JSON / Go cover.out.
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

export const MAX_FILES = 300;
export const MAX_WORST = 20;
export const MAX_GAP_RANGES = 400;

export function parseLcov(text) {
  const files = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      cur = { file: line.slice(3), hits: new Map() };
      files.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith("DA:")) {
      const body = line.slice(3);
      const comma = body.indexOf(",");
      if (comma === -1) continue;
      const ln = Number(body.slice(0, comma));
      const hits = Number(body.slice(comma + 1));
      if (Number.isInteger(ln) && ln > 0) cur.hits.set(ln, hits);
    } else if (line === "end_of_record") {
      cur = null;
    }
  }
  return { files };
}

// UPSTREAM FIX: expand [startLine, endLine] span instead of recording only startLine
export function parseGoCover(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("mode:")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const loc = parts[0];
    const count = Number(parts[parts.length - 1]);
    const colon = loc.lastIndexOf(":");
    if (colon === -1) continue;
    const file = loc.slice(0, colon);
    const range = loc.slice(colon + 1);
    const rangeParts = range.split(",");
    const startLine = Number(rangeParts[0].split(".")[0]);
    const endLineRaw = rangeParts.length > 1 ? Number(rangeParts[1].split(".")[0]) : startLine;
    const endLine = Number.isInteger(endLineRaw) && endLineRaw >= startLine ? endLineRaw : startLine;
    if (!Number.isInteger(startLine) || startLine <= 0) continue;
    let byLine = map.get(file);
    if (!byLine) { byLine = new Map(); map.set(file, byLine); }
    for (let ln = startLine; ln <= endLine; ln += 1) {
      let counts = byLine.get(ln);
      if (!counts) { counts = new Set(); byLine.set(ln, counts); }
      counts.add(count);
    }
  }
  const files = [];
  for (const [file, byLine] of map) {
    const hits = new Map();
    for (const [ln, counts] of byLine) {
      let covered = false;
      for (const c of counts) if (c > 0) { covered = true; break; }
      hits.set(ln, covered ? 1 : 0);
    }
    files.push({ file, hits });
  }
  return { files };
}

export function parseIstanbul(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("覆盖率 JSON 根节点必须为对象");
  }
  const files = [];
  for (const [file, rec] of Object.entries(obj)) {
    if (!rec || typeof rec !== "object") continue;
    const statementMap = rec.statementMap || {};
    const counts = rec.s || {};
    const lineCount = new Map();
    for (const [sidRaw, span] of Object.entries(statementMap)) {
      const line = span?.start?.line;
      if (!Number.isInteger(line) || line <= 0) continue;
      const c = Number(counts[sidRaw]) || 0;
      const prev = lineCount.get(line) || 0;
      lineCount.set(line, Math.max(prev, c));
    }
    const hits = new Map();
    for (const [ln, c] of lineCount) hits.set(ln, c > 0 ? 1 : 0);
    if (hits.size === 0) continue;
    files.push({ file, hits });
  }
  return { files };
}

// UPSTREAM FIX: attribute-order independent & supports both single and double XML quotes
export function parseCobertura(text) {
  const files = [];
  const classRe = /<class\b([^>]*)>([\s\S]*?)<\/class>/g;
  const attrRe = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const parseAttrs = (rawAttrs) => {
    const attrs = {};
    attrRe.lastIndex = 0;
    let am;
    while ((am = attrRe.exec(rawAttrs))) {
      attrs[am[1]] = am[2] !== undefined ? am[2] : am[3];
    }
    return attrs;
  };
  let m;
  while ((m = classRe.exec(text))) {
    const clsAttrs = parseAttrs(m[1]);
    const file = clsAttrs.filename;
    if (!file) continue;
    const body = m[2];
    const hits = new Map();
    const lineRe = /<line\b([^>]*?)\/?>/g;
    let lm;
    while ((lm = lineRe.exec(body))) {
      const la = parseAttrs(lm[1]);
      if (la.number === undefined || la.hits === undefined) continue;
      const ln = Number(la.number);
      const h = Number(la.hits);
      if (Number.isInteger(ln) && ln > 0 && Number.isFinite(h)) {
        const prev = hits.get(ln) || 0;
        hits.set(ln, Math.max(prev, h));
      }
    }
    if (hits.size === 0) continue;
    files.push({ file, hits });
  }
  return { files };
}

const FORMAT_DETECT = [
  ["cobertura", /cobertura|coverage\.xml$|\.xml$/i],
  ["json", /coverage-final\.json|\.json$/i],
  ["go", /cover\.out$/i],
  ["lcov", /lcov|\.info$/i],
];

async function statSafe(p) {
  try { return await stat(p); } catch { return null; }
}

async function isInsideSandbox(rootDir, candidate) {
  if (!rootDir) return true;
  const realRoot = await realpath(rootDir);
  const lst = await lstat(candidate).catch(() => null);
  if (!lst) return false;
  if (lst.isSymbolicLink()) {
    const rt = await realpath(candidate).catch(() => null);
    if (!rt) return false;
    const rel = relative(realRoot, rt);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
  }
  const rt = await realpath(candidate);
  const rel = relative(realRoot, rt);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

export async function discoverCoverageFile(targetPath, sandboxRoot = null) {
  const s = await statSafe(targetPath);
  if (!s) return null;
  if (s.isFile()) {
    if (!(await isInsideSandbox(sandboxRoot, targetPath))) return null;
    return targetPath;
  }
  if (!s.isDirectory()) return null;
  const names = [
    "lcov.info", "coverage.lcov", "coverage-final.json",
    "coverage.xml", "cobertura.xml", "cover.out",
  ];
  for (const n of names) {
    const p = join(targetPath, n);
    if ((await statSafe(p))?.isFile() && (await isInsideSandbox(sandboxRoot, p))) return p;
  }
  const entries = await readdir(targetPath).catch(() => []);
  for (const e of entries) {
    const p = join(targetPath, e);
    const es = await statSafe(p);
    if (es?.isFile() && /lcov|coverage|cover\.out/i.test(basename(e)) && (await isInsideSandbox(sandboxRoot, p))) {
      return p;
    }
  }
  return null;
}

export function detectFormat(filePath, hint) {
  if (hint && hint !== "auto") return hint;
  for (const [fmt, re] of FORMAT_DETECT) {
    if (re.test(filePath)) return fmt;
  }
  return "lcov";
}

export async function loadCoverage(targetPath, formatHint, sandboxRoot = null) {
  const file = await discoverCoverageFile(targetPath, sandboxRoot);
  if (!file) throw new Error(`在 ${JSON.stringify(targetPath)} 中未找到覆盖率报告文件`);
  const fmt = detectFormat(file, formatHint);
  const text = await readFile(file, "utf8");
  if (fmt === "json") {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error(`覆盖率 JSON 解析失败：${e.message}`); }
    return { format: fmt, file, ...parseIstanbul(obj) };
  }
  if (fmt === "cobertura") return { format: fmt, file, ...parseCobertura(text) };
  if (fmt === "go") return { format: fmt, file, ...parseGoCover(text) };
  return { format: fmt, file, ...parseLcov(text) };
}

export function summarize(files) {
  let coveredLines = 0, totalLines = 0;
  const outFiles = [];
  for (const f of files) {
    let covered = 0, total = 0;
    const uncovered = [];
    for (const [ln, h] of f.hits) {
      total += 1;
      if (h > 0) covered += 1; else uncovered.push(ln);
    }
    coveredLines += covered; totalLines += total;
    outFiles.push({
      file: f.file,
      linePercent: total === 0 ? 0 : Math.round((covered / total) * 1000) / 10,
      coveredLines: covered,
      totalLines: total,
      uncoveredLineCount: uncovered.length,
      _uncovered: uncovered,
    });
  }
  outFiles.sort((a, b) => a.linePercent - b.linePercent || b.uncoveredLineCount - a.uncoveredLineCount);
  const linePercent = totalLines === 0 ? 0 : Math.round((coveredLines / totalLines) * 1000) / 10;
  return { coveredLines, totalLines, linePercent, files: outFiles };
}

export function ranges(lines) {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out = [];
  let start = null, end = null;
  for (const ln of sorted) {
    if (start === null) { start = end = ln; }
    else if (ln === end + 1) { end = ln; }
    else { out.push({ start, end }); start = end = ln; }
  }
  if (start !== null) out.push({ start, end });
  return out;
}
