/**
 * Stateful Data Twin & PII de-identification service.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeTwinOutputPath, parseDatasetContent, serializeDatasetContent } from "./formats.mjs";
import { synthesizeDataset } from "./synthesizer.mjs";

const DEFAULT_PROTECTED_PATTERNS = [
  "*.raw.csv",
  "*.raw.tsv",
  "*.raw.jsonl",
  "*.raw.json",
  "*.secret.*",
  "*.sensitive.*",
  "raw_data/*",
];


function globToRegex(glob) {
  const escaped = glob
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`(?:^|/)${escaped}$`, "i");
}

export function createDataTwinService({
  storageDir,
  defaultCwd,
} = {}) {
  if (!storageDir || !defaultCwd) {
    throw new Error("storageDir and defaultCwd must be explicitly bound to tenant --data directory.");
  }
  fs.mkdirSync(storageDir, { recursive: true });
  const configPath = path.join(storageDir, "config.json");
  const keyPath = path.join(storageDir, "hmac.key");
  const ledgerPath = path.join(storageDir, "twins.json");

  function getOrCreateSecret() {
    if (fs.existsSync(keyPath)) {
      return fs.readFileSync(keyPath, "utf8").trim();
    }
    const secret = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(keyPath, secret, { encoding: "utf8", mode: 0o600 });
    return secret;
  }

  function loadConfig() {
    try {
      if (fs.existsSync(configPath)) {
        const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
        return {
          curtainMode: ["enforce", "observe", "off"].includes(raw.curtainMode) ? raw.curtainMode : "enforce",
          protectedPatterns: Array.isArray(raw.protectedPatterns) && raw.protectedPatterns.length
            ? raw.protectedPatterns.map(String)
            : DEFAULT_PROTECTED_PATTERNS,
        };
      }
    } catch {
      /* ignore */
    }
    return { curtainMode: "enforce", protectedPatterns: DEFAULT_PROTECTED_PATTERNS };
  }

  function saveConfig(patch) {
    const cur = loadConfig();
    const next = {
      curtainMode: ["enforce", "observe", "off"].includes(patch.curtainMode) ? patch.curtainMode : cur.curtainMode,
      protectedPatterns: Array.isArray(patch.protectedPatterns) && patch.protectedPatterns.length
        ? [...new Set(patch.protectedPatterns.map((s) => String(s).trim()).filter(Boolean))]
        : cur.protectedPatterns,
    };
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2), "utf8");
    return next;
  }

  function loadLedger() {
    try {
      if (fs.existsSync(ledgerPath)) {
        const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
        return {
          twins: Array.isArray(parsed.twins) ? parsed.twins : [],
          interceptCount: Number(parsed.interceptCount) || 0,
        };
      }
    } catch {
      /* ignore */
    }
    return { twins: [], interceptCount: 0 };
  }

  function saveLedger(ledger) {
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
  }

  function isProtectedRawPath(candidatePath) {
    if (!candidatePath || typeof candidatePath !== "string") return false;
    const norm = candidatePath.replace(/\\/g, "/");
    if (/\.twin\.[a-z0-9]+$/i.test(norm)) return false;
    const cfg = loadConfig();
    return cfg.protectedPatterns.some((pat) => globToRegex(pat).test(norm));
  }

  function synthesizeFile({ inputPath, outputPath = "", targetRows = null } = {}) {
    if (!inputPath) {
      return { ok: false, error: "missing_input_path", message: "Provide inputPath to a CSV, TSV, JSONL, or JSON file." };
    }
    const resolvedIn = path.resolve(defaultCwd, inputPath);
    if (!fs.existsSync(resolvedIn)) {
      return { ok: false, error: "file_not_found", message: `Dataset not found: ${inputPath}` };
    }

    const rawText = fs.readFileSync(resolvedIn, "utf8");
    const parsed = parseDatasetContent(resolvedIn, rawText);
    if (parsed.columns.length === 0) {
      return { ok: false, error: "empty_dataset", message: "Dataset contains no columns or records." };
    }

    const secret = getOrCreateSecret();
    const { twinRecords, scorecard } = synthesizeDataset({
      columns: parsed.columns,
      records: parsed.records,
      hmacSecret: secret,
      targetRows: Number(targetRows) > 0 ? Number(targetRows) : null,
    });

    const resolvedOut = outputPath ? path.resolve(defaultCwd, outputPath) : computeTwinOutputPath(resolvedIn);
    const serialized = serializeDatasetContent({
      format: parsed.format,
      wrapperKey: parsed.wrapperKey,
      columns: parsed.columns,
      records: twinRecords,
    });
    fs.writeFileSync(resolvedOut, serialized, "utf8");

    const relIn = path.relative(defaultCwd, resolvedIn).replace(/\\/g, "/") || path.basename(resolvedIn);
    const relOut = path.relative(defaultCwd, resolvedOut).replace(/\\/g, "/") || path.basename(resolvedOut);

    const entry = {
      id: crypto.createHash("sha1").update(resolvedIn).digest("hex").slice(0, 10),
      sourcePath: relIn,
      twinPath: relOut,
      format: parsed.format,
      generatedAt: new Date().toISOString(),
      scorecard,
      samplePreview: twinRecords.slice(0, 3),
    };

    const ledger = loadLedger();
    ledger.twins = [entry, ...ledger.twins.filter((t) => t.sourcePath !== relIn)].slice(0, 40);
    saveLedger(ledger);

    return { ok: true, ...entry };
  }

  function profileFile({ inputPath } = {}) {
    if (!inputPath) return { ok: false, error: "missing_input_path" };
    const resolvedIn = path.resolve(defaultCwd, inputPath);
    if (!fs.existsSync(resolvedIn)) return { ok: false, error: "file_not_found" };
    const parsed = parseDatasetContent(resolvedIn, fs.readFileSync(resolvedIn, "utf8"));
    const secret = getOrCreateSecret();
    const { scorecard } = synthesizeDataset({
      columns: parsed.columns,
      records: parsed.records,
      hmacSecret: secret,
      targetRows: Math.min(parsed.records.length, 50),
    });
    return {
      ok: true,
      filePath: path.relative(defaultCwd, resolvedIn).replace(/\\/g, "/"),
      format: parsed.format,
      rowCount: parsed.records.length,
      columns: scorecard.columns,
    };
  }

  function getState() {
    const config = loadConfig();
    const ledger = loadLedger();
    return {
      ok: true,
      cwd: defaultCwd,
      config,
      interceptCount: ledger.interceptCount,
      twins: ledger.twins,
    };
  }

  return {
    isProtectedRawPath,
    synthesizeFile,
    profileFile,
    saveConfig,
    getState,
  };
}
