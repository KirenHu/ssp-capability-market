/**
 * Zero-dependency RFC 4180 CSV / TSV, JSONL, and JSON tabular dataset reader & writer.
 */
import path from "node:path";

export function parseDelimited(text, delimiter = ",") {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const s = String(text || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && s[i + 1] === "\n") i += 1;
      row.push(field);
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return { columns: [], records: [] };
  const columns = rows[0].map((c, idx) => c.trim() || `col_${idx + 1}`);
  const records = rows.slice(1).map((r) => {
    const obj = {};
    for (let j = 0; j < columns.length; j += 1) {
      const val = r[j] ?? "";
      obj[columns[j]] = val === "" ? null : val;
    }
    return obj;
  });
  return { columns, records };
}

export function serializeDelimited(columns, records, delimiter = ",") {
  const escapeCell = (v) => {
    if (v === null || v === undefined) return "";
    let str = String(v);
    const isNumericNeg = typeof v === "number" || /^-\d+(?:\.\d+)?$/.test(str);
    if (/^[=+@\t\r]/.test(str) || (str.startsWith("-") && !isNumericNeg)) {
      str = "'" + str;
    }
    if (str.includes(delimiter) || str.includes('"') || str.includes("\n") || str.includes("\r")) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const lines = [columns.map(escapeCell).join(delimiter)];
  for (const rec of records) {
    lines.push(columns.map((c) => escapeCell(rec[c])).join(delimiter));
  }
  return `${lines.join("\n")}\n`;
}

export function parseDatasetContent(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsv") {
    return { format: "tsv", ...parseDelimited(content, "\t") };
  }
  if (ext === ".jsonl" || ext === ".ndjson") {
    const records = String(content || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const colSet = new Set();
    records.forEach((r) => Object.keys(r || {}).forEach((k) => colSet.add(k)));
    return { format: "jsonl", columns: [...colSet], records };
  }
  if (ext === ".json") {
    const parsed = JSON.parse(content);
    let wrapperKey = null;
    let records = [];
    if (Array.isArray(parsed)) {
      records = parsed;
    } else if (parsed && typeof parsed === "object") {
      for (const k of ["data", "rows", "items", "records"]) {
        if (Array.isArray(parsed[k])) {
          wrapperKey = k;
          records = parsed[k];
          break;
        }
      }
    }
    const colSet = new Set();
    records.forEach((r) => Object.keys(r || {}).forEach((k) => colSet.add(k)));
    return { format: "json", wrapperKey, columns: [...colSet], records };
  }
  return { format: "csv", ...parseDelimited(content, ",") };
}

export function serializeDatasetContent({ format, wrapperKey, columns, records }) {
  if (format === "tsv") return serializeDelimited(columns, records, "\t");
  if (format === "jsonl") return `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  if (format === "json") {
    const payload = wrapperKey ? { [wrapperKey]: records } : records;
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  return serializeDelimited(columns, records, ",");
}

export function computeTwinOutputPath(rawPath) {
  const dir = path.dirname(rawPath);
  const ext = path.extname(rawPath);
  let base = path.basename(rawPath, ext);
  base = base.replace(/\.(?:raw|secret|sensitive|prod)$/i, "");
  if (base.endsWith(".twin")) return path.join(dir, `${base}${ext}`);
  return path.join(dir, `${base}.twin${ext}`);
}
