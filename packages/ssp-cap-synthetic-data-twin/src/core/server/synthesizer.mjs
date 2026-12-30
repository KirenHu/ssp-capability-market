/**
 * Deterministic Format-Preserving & Referentially-Consistent Synthetic Data Twin Engine.
 * Zero LLM tokens: preserves column schema, null ratios, statistical distributions, and HMAC cross-table foreign keys.
 */
import crypto from "node:crypto";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const SECRET_RE = /^(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{12,})$/;
const GOV_OR_CARD_RE = /^(?:[STFGM]\d{7}[A-Z]|\d{3}-\d{2}-\d{4}|\d{15,19})$/i;
const PHONE_RE = /^\+?\d[\d\s()-]{6,18}\d$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const KEY_HEADER_RE = /(?:^id$|_id$|Id$|_key$|Key$|_code$|account_no|order_no|customer_no|member_no)/;
const NAME_HEADER_RE = /(?:^name$|full_?name|first_?name|last_?name|customer_?name|user_?name|patient_?name|employee_?name|author)/i;

const SYNTH_FIRST = ["Alex", "Jordan", "Taylor", "Morgan", "Casey", "Riley", "Avery", "Quinn", "Skyler", "Cameron", "Rowan", "sage"];
const SYNTH_LAST = ["Chen", "Patel", "Silva", "Tan", "Kim", "Rivera", "Brooks", "Hayes", "Lin", "foster", "Meyer", "reed"];

function hmacBytes(secret, domain, value) {
  return crypto.createHmac("sha256", secret).update(`${domain}:${String(value)}`).digest();
}

function createSeededRng(seedBuf) {
  let state = seedBuf.readUInt32LE(0) || 0x6d2b79f5;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pseudonymizeFormatPreserving(value, kind, secret) {
  const str = String(value);
  const digest = hmacBytes(secret, kind, str);
  const hex = digest.toString("hex");

  if (kind === "email") {
    return ["user_" + hex.slice(0, 8), "example.com"].join("@");
  }
  if (kind === "uuid") {
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }
  if (kind === "ipv4") {
    return `10.${digest[0]}.${digest[1]}.${(digest[2] % 253) + 1}`;
  }
  if (kind === "api_secret") {
    const prefix = str.slice(0, 4);
    return `${prefix}_TWIN_REDACTED_${hex.slice(0, 16)}`;
  }
  if (kind === "person_name") {
    const f = SYNTH_FIRST[digest[0] % SYNTH_FIRST.length];
    const l = SYNTH_LAST[digest[1] % SYNTH_LAST.length];
    return `${f[0].toUpperCase()}${f.slice(1)} ${l[0].toUpperCase()}${l.slice(1)}`;
  }
  if (kind === "phone" || kind === "gov_or_card_id" || kind === "relational_key") {
    // Character-class preserving bijective-like HMAC mask (keeps prefixes like `USR-` or `+65 ` intact!)
    let cursor = 0;
    let out = "";
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      // Preserve leading country code `+65` or short uppercase prefix `USR-`
      if (i < 4 && (kind === "relational_key" || kind === "phone") && /[A-Z+-]/.test(ch)) {
        out += ch;
        continue;
      }
      const b = digest[cursor % digest.length] ^ ((cursor * 31) & 0xff);
      cursor += 1;
      if (ch >= "0" && ch <= "9") {
        // Avoid leading zero on pure numeric IDs
        const digit = i === 0 && str.length > 1 ? (b % 9) + 1 : b % 10;
        out += String(digit);
      } else if (ch >= "A" && ch <= "Z") {
        out += String.fromCharCode(65 + (b % 26));
      } else if (ch >= "a" && ch <= "z") {
        out += String.fromCharCode(97 + (b % 26));
      } else {
        out += ch;
      }
    }
    return typeof value === "number" ? Number(out) : out;
  }
  return `twin_${hex.slice(0, 10)}`;
}

export function profileColumn(colName, rawValues) {
  const total = rawValues.length;
  const nonNull = rawValues.filter((v) => v !== null && v !== undefined && String(v).trim() !== "");
  const nullCount = total - nonNull.length;
  const nullRate = total > 0 ? nullCount / total : 0;

  if (nonNull.length === 0) {
    return { name: colName, kind: "empty", pii: false, nullRate: 1, total };
  }

  const strs = nonNull.map((v) => String(v).trim());
  const ratioMatch = (rx) => strs.filter((s) => rx.test(s)).length / strs.length;

  if (ratioMatch(SECRET_RE) >= 0.5) return { name: colName, kind: "api_secret", pii: true, nullRate, total };
  if (ratioMatch(EMAIL_RE) >= 0.7) return { name: colName, kind: "email", pii: true, nullRate, total };
  if (ratioMatch(UUID_RE) >= 0.7) return { name: colName, kind: "uuid", pii: true, nullRate, total };
  if (ratioMatch(IPV4_RE) >= 0.7) return { name: colName, kind: "ipv4", pii: true, nullRate, total };
  if (ratioMatch(GOV_OR_CARD_RE) >= 0.6) return { name: colName, kind: "gov_or_card_id", pii: true, nullRate, total };
  if ((/phone|mobile|tel/i.test(colName) && ratioMatch(PHONE_RE) >= 0.5) || (ratioMatch(PHONE_RE) >= 0.85 && strs[0].includes("+"))) {
    return { name: colName, kind: "phone", pii: true, nullRate, total };
  }
  if (KEY_HEADER_RE.test(colName)) {
    return { name: colName, kind: "relational_key", pii: true, nullRate, total, uniqueCount: new Set(strs).size };
  }
  if (NAME_HEADER_RE.test(colName)) {
    return { name: colName, kind: "person_name", pii: true, nullRate, total };
  }

  // Boolean check
  if (strs.every((s) => /^(?:true|false)$/i.test(s))) {
    const trueRate = strs.filter((s) => /^true$/i.test(s)).length / strs.length;
    return { name: colName, kind: "boolean", pii: false, nullRate, trueRate, total };
  }

  // ISO date / timestamp check
  if (ratioMatch(ISO_DATE_RE) >= 0.8) {
    const epochs = strs.map((s) => Date.parse(s)).filter(Number.isFinite);
    const hasTime = strs.some((s) => s.includes(":") || s.includes("T"));
    return {
      name: colName,
      kind: "iso_datetime",
      pii: false,
      nullRate,
      minEpoch: Math.min(...epochs),
      maxEpoch: Math.max(...epochs),
      hasTime,
      total,
    };
  }

  // Numeric check
  const nums = strs.map((s) => Number(s));
  if (nums.every((n) => Number.isFinite(n))) {
    const isInt = strs.every((s) => /^-?\d+$/.test(s));
    let maxDecimals = 0;
    if (!isInt) {
      for (const s of strs) {
        const dot = s.indexOf(".");
        if (dot !== -1) maxDecimals = Math.max(maxDecimals, Math.min(6, s.length - dot - 1));
      }
    }
    const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
    const variance = nums.reduce((acc, v) => acc + (v - mean) ** 2, 0) / Math.max(1, nums.length);
    const std = Math.sqrt(variance);
    return {
      name: colName,
      kind: isInt ? "integer" : "float",
      pii: false,
      nullRate,
      min: Math.min(...nums),
      max: Math.max(...nums),
      mean,
      std,
      decimals: maxDecimals || 2,
      wasNumberType: nonNull.every((v) => typeof v === "number"),
      total,
    };
  }

  // Low-cardinality categorical vs free text
  const freqMap = new Map();
  for (const s of strs) freqMap.set(s, (freqMap.get(s) || 0) + 1);
  if (freqMap.size <= Math.max(12, Math.floor(strs.length * 0.3)) && strs.every((s) => s.length <= 40 && !EMAIL_RE.test(s))) {
    const weights = [...freqMap.entries()].map(([val, count]) => ({ val, weight: count / strs.length }));
    return { name: colName, kind: "categorical", pii: false, nullRate, weights, uniqueCount: freqMap.size, total };
  }

  const avgLen = Math.round(strs.reduce((a, s) => a + s.length, 0) / strs.length);
  return { name: colName, kind: "free_text", pii: true, nullRate, avgLen, total };
}

function sampleWeighted(weights, rng) {
  const r = rng();
  let acc = 0;
  for (const item of weights) {
    acc += item.weight;
    if (r <= acc) return item.val;
  }
  return weights[weights.length - 1]?.val ?? "";
}

function sampleGaussianClamped(profile, rng) {
  if (profile.std === 0 || profile.min === profile.max) return profile.min;
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  const raw = profile.mean + z * profile.std;
  return Math.min(profile.max, Math.max(profile.min, raw));
}

export function synthesizeDataset({ columns, records, hmacSecret, targetRows = null }) {
  const rowCount = targetRows && targetRows > 0 ? targetRows : records.length;
  const profiles = columns.map((col) => profileColumn(col, records.map((r) => r?.[col])));
  const rng = createSeededRng(crypto.createHash("sha256").update(hmacSecret).update(columns.join("|")).digest());

  const twinRecords = [];
  for (let i = 0; i < rowCount; i += 1) {
    const srcRow = records.length > 0 ? records[i % records.length] : {};
    const outRow = {};

    for (const prof of profiles) {
      const col = prof.name;
      const srcVal = srcRow?.[col];

      // Preserve exact row-level null occurrence when rowCount matches source, else sample nullRate
      const isNull = rowCount === records.length
        ? (srcVal === null || srcVal === undefined || String(srcVal).trim() === "")
        : rng() < prof.nullRate;

      if (isNull || prof.kind === "empty") {
        outRow[col] = null;
        continue;
      }

      if (
        prof.kind === "relational_key" ||
        prof.kind === "email" ||
        prof.kind === "uuid" ||
        prof.kind === "ipv4" ||
        prof.kind === "phone" ||
        prof.kind === "gov_or_card_id" ||
        prof.kind === "api_secret" ||
        prof.kind === "person_name"
      ) {
        // Deterministic HMAC mapping preserves 100% foreign-key referential integrity across multi-file joins!
        const basis = srcVal !== null && srcVal !== undefined && String(srcVal).trim() !== "" ? srcVal : `row_${i}`;
        outRow[col] = pseudonymizeFormatPreserving(basis, prof.kind, hmacSecret);
      } else if (prof.kind === "boolean") {
        const b = rng() < prof.trueRate;
        outRow[col] = typeof srcVal === "boolean" ? b : String(b);
      } else if (prof.kind === "iso_datetime") {
        const span = Math.max(0, prof.maxEpoch - prof.minEpoch);
        const epoch = Math.round(prof.minEpoch + rng() * span);
        const iso = new Date(epoch).toISOString();
        outRow[col] = prof.hasTime ? iso : iso.slice(0, 10);
      } else if (prof.kind === "integer") {
        const sampled = Math.round(sampleGaussianClamped(prof, rng));
        outRow[col] = prof.wasNumberType ? sampled : String(sampled);
      } else if (prof.kind === "float") {
        const sampled = Number(sampleGaussianClamped(prof, rng).toFixed(prof.decimals));
        outRow[col] = prof.wasNumberType ? sampled : sampled.toFixed(prof.decimals);
      } else if (prof.kind === "categorical") {
        outRow[col] = sampleWeighted(prof.weights, rng);
      } else {
        const tokenCount = Math.max(2, Math.round((prof.avgLen || 16) / 6));
        const words = Array.from({ length: tokenCount }, (_, w) => `token_${Math.floor(rng() * 900 + 100)}_${w}`);
        outRow[col] = words.join(" ").slice(0, Math.max(8, prof.avgLen || 16));
      }
    }
    twinRecords.push(outRow);
  }

  // Compute zero-PII fidelity scorecard
  const twinProfiles = columns.map((col) => profileColumn(col, twinRecords.map((r) => r?.[col])));
  const numericDeltas = [];
  const nullDeltas = [];

  const columnReport = profiles.map((p, idx) => {
    const tp = twinProfiles[idx];
    const nullDelta = Math.abs((p.nullRate || 0) - (tp.nullRate || 0));
    nullDeltas.push(nullDelta);
    let meanParityPct = null;
    if ((p.kind === "integer" || p.kind === "float") && (tp.kind === "integer" || tp.kind === "float")) {
      const denom = Math.max(1e-6, Math.abs(p.mean) || p.std || 1);
      const err = Math.min(1, Math.abs(p.mean - tp.mean) / denom);
      meanParityPct = Math.round((1 - err) * 100);
      numericDeltas.push(meanParityPct);
    }
    return {
      column: p.name,
      kind: p.kind,
      piiProtected: p.pii,
      nullRatePct: Math.round((p.nullRate || 0) * 100),
      mean: p.mean !== undefined ? Number(p.mean.toFixed(3)) : undefined,
      twinMean: tp.mean !== undefined ? Number(tp.mean.toFixed(3)) : undefined,
      meanParityPct,
    };
  });

  const avgNullParity = nullDeltas.length
    ? Math.round((1 - nullDeltas.reduce((a, b) => a + b, 0) / nullDeltas.length) * 100)
    : 100;
  const avgMeanParity = numericDeltas.length
    ? Math.round(numericDeltas.reduce((a, b) => a + b, 0) / numericDeltas.length)
    : 100;

  return {
    twinRecords,
    scorecard: {
      sourceRows: records.length,
      twinRows: twinRecords.length,
      totalColumns: columns.length,
      piiColumnsProtected: profiles.filter((p) => p.pii).length,
      nullParityPct: avgNullParity,
      numericMeanParityPct: avgMeanParity,
      columns: columnReport,
    },
  };
}
