#!/usr/bin/env node
/**
 * Build or update `state/registry_state.jsonl.gz` and `state/baseline_meta.json`
 * deterministically from Phase-1 synthesis files (or upsert monthly audit deltas).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`Usage:
  # Build baseline deterministically from Phase-1 synthesis files
  node pipeline/build_baseline_state.mjs \\
    --master-ledger <phase1_master_ledger.jsonl> \\
    --whitelist <phase1_final_whitelist.json> \\
    --merged <phase1_merged_ledger.json> \\
    [--audited-at <ISO8601>] \\
    [--out-dir <repo/state>]

  # Upsert newly audited outcomes into existing state/registry_state.jsonl.gz
  node pipeline/build_baseline_state.mjs \\
    --upsert <delta_outcomes.json|jsonl> \\
    [--run-id <monthly-YYYY-MM>] \\
    [--out-dir <repo/state>]
`);
}

function parseArgs(argv) {
  const opts = {
    masterLedger: null,
    whitelist: null,
    merged: null,
    upsert: null,
    runId: null,
    auditedAt: '2026-12-29T03:48:11.809Z',
    outDir: path.join(REPO_ROOT, 'state'),
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--master-ledger') opts.masterLedger = path.resolve(argv[++i]);
    else if (a === '--whitelist') opts.whitelist = path.resolve(argv[++i]);
    else if (a === '--merged') opts.merged = path.resolve(argv[++i]);
    else if (a === '--upsert') opts.upsert = path.resolve(argv[++i]);
    else if (a === '--run-id') opts.runId = argv[++i];
    else if (a === '--audited-at') opts.auditedAt = argv[++i];
    else if (a === '--out-dir') opts.outDir = path.resolve(argv[++i]);
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

/**
 * Determine whether an eliminated item is eligible for re-check upon a future version bump.
 * - false: permanent non-starters (official host packages, platform-base, LLM-native 85+,
 *          host UI/theme/skin/pet/plugin-market, hard own-copyleft, desktop OS/GUI/Office/WPS, deprecated)
 * - true:  fixable version bumps (missing LICENSE/undeclared/single bad dep, broken/placeholder build,
 *          missing single Linux wheel architecture)
 */
export function computeRecheckEligible(rec, sourceType, disposition) {
  if (disposition === 'RETAINED') return true;
  if (disposition === 'MERGED') return false;
  if (sourceType === 'official') return false;

  const redline = String(rec.redline_code || '');
  const ev = String(rec.evidence_summary || '');

  if (redline === 'R3_PLATFORM_BASE_OR_LLM_NATIVE' || redline === 'R3_LLM_NATIVE_85PLUS') {
    return false;
  }

  if (redline === 'R1_LICENSE') {
    return /missing|empty|noassertion|undeclared|null|lacks an explicit license|hasLicense=false|unverified|transitive|dependency|dep|pymupdf|pandoc|lgpl|mpl|weak_copyleft/i.test(
      ev
    );
  }

  if (redline === 'R2_HOST_COUPLED_OR_INCOMPLETE') {
    if (
      /deprecated|theme|skin|wallpaper|pet|娱乐|美化|ui|sidebar|client|market|updater|host_coupled|cordis|镜像复刻/i.test(
        ev
      )
    ) {
      return false;
    }
    return /install_failed|boot_failed|empty|reserved|placeholder|404|unpublished|dead|unreachable|stage.*incomplete/i.test(
      ev
    );
  }

  if (redline === 'R4_NOT_LINUX_HEADLESS') {
    if (
      /macos|darwin|applescript|osascript|win32|windows|powershell|office|wps|electron|gui|desktop/i.test(
        ev
      )
    ) {
      return false;
    }
    return /wheel|arm64|single-arch|aarch64|missing linux/i.test(ev);
  }

  return false;
}

function normalizeDisposition(raw) {
  if (raw === 'RETAINED_CANDIDATE' || raw === 'RETAINED') return 'RETAINED';
  if (raw === 'MERGED') return 'MERGED';
  if (raw === 'ELIMINATED') return 'ELIMINATED';
  throw new Error(`Unsupported disposition: ${raw}`);
}

function normalizeSourceType(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'official') return 'official';
  if (s === 'community') return 'community';
  throw new Error(`Unsupported source_type/source_group: ${raw}`);
}

function writeStateAndMeta(recordsMap, outDir, historyEntry, prevMeta = null) {
  fs.mkdirSync(outDir, { recursive: true });

  // Deterministic ordering by canonical id
  const sortedIds = Array.from(recordsMap.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let retained = 0;
  let merged = 0;
  let eliminated = 0;
  let official = 0;
  let community = 0;
  let recheckEligibleElim = 0;
  let permanentElim = 0;
  const byRedline = {};

  const lines = new Array(sortedIds.length);
  for (let i = 0; i < sortedIds.length; i++) {
    const rec = recordsMap.get(sortedIds[i]);
    if (rec.disposition === 'RETAINED') retained++;
    else if (rec.disposition === 'MERGED') merged++;
    else if (rec.disposition === 'ELIMINATED') {
      eliminated++;
      if (rec.recheck_eligible) recheckEligibleElim++;
      else permanentElim++;
    }
    if (rec.source_type === 'official') official++;
    else community++;

    const rc = rec.redline_code || 'NONE';
    byRedline[rc] = (byRedline[rc] || 0) + 1;

    lines[i] = JSON.stringify({
      id: rec.id,
      source_type: rec.source_type,
      version: rec.version,
      disposition: rec.disposition,
      redline_code: rc,
      target_service_id: rec.target_service_id ?? null,
      audited_at: rec.audited_at,
      recheck_eligible: Boolean(rec.recheck_eligible)
    });
  }

  const total = sortedIds.length;
  if (retained + merged + eliminated !== total) {
    throw new Error(`Disposition conservation failed: ${retained}+${merged}+${eliminated} != ${total}`);
  }
  if (official + community !== total) {
    throw new Error(`Source conservation failed: ${official}+${community} != ${total}`);
  }

  const jsonlBuffer = Buffer.from(lines.join('\n') + '\n', 'utf8');
  const uncompressedSha256 = crypto.createHash('sha256').update(jsonlBuffer).digest('hex');

  // Deterministic gzip (mtime=0 via OS header zeroing is handled by level 9; store both hashes)
  const gzBuffer = zlib.gzipSync(jsonlBuffer, { level: 9 });
  // Zero out gzip MTIME bytes (offsets 4..7) and OS byte (offset 9 -> 0x03 Unix) for bit-for-bit reproducibility
  gzBuffer[4] = 0;
  gzBuffer[5] = 0;
  gzBuffer[6] = 0;
  gzBuffer[7] = 0;
  gzBuffer[9] = 3;

  const stateSha256 = crypto.createHash('sha256').update(gzBuffer).digest('hex');
  const statePath = path.join(outDir, 'registry_state.jsonl.gz');
  const metaPath = path.join(outDir, 'baseline_meta.json');

  fs.writeFileSync(statePath, gzBuffer);

  const history = Array.isArray(prevMeta?.history) ? [...prevMeta.history, historyEntry] : [historyEntry];
  const meta = {
    schema_version: '1.0.0',
    generated_at: historyEntry.audited_at,
    state_file: 'state/registry_state.jsonl.gz',
    state_file_bytes: gzBuffer.length,
    state_file_sha256: stateSha256,
    uncompressed_bytes: jsonlBuffer.length,
    uncompressed_sha256: uncompressedSha256,
    counts: {
      total,
      unique_ids: total,
      retained,
      merged,
      eliminated,
      official,
      community,
      recheck_eligible_eliminated: recheckEligibleElim,
      permanent_eliminated: permanentElim,
      conservation_verified: retained + merged + eliminated === total
    },
    by_redline_code: Object.fromEntries(Object.entries(byRedline).sort(([a], [b]) => a.localeCompare(b))),
    last_monthly_run: historyEntry.run_id === 'phase1-baseline' ? null : historyEntry.run_id,
    history
  };

  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return { statePath, metaPath, meta };
}

function buildFromPhase1(opts) {
  for (const [label, p] of [
    ['--master-ledger', opts.masterLedger],
    ['--whitelist', opts.whitelist],
    ['--merged', opts.merged]
  ]) {
    if (!p || !fs.existsSync(p)) {
      throw new Error(`Required input ${label} missing or not found: ${p}`);
    }
  }

  const whitelist = JSON.parse(fs.readFileSync(opts.whitelist, 'utf8'));
  const mergedList = JSON.parse(fs.readFileSync(opts.merged, 'utf8'));

  const wlTargetById = new Map();
  for (const w of whitelist) {
    wlTargetById.set(w.id, w.target_service_id);
  }
  const mergedTargetById = new Map();
  for (const m of mergedList) {
    const target = m.merged_into_target_service_id || wlTargetById.get(m.merged_into_id) || null;
    mergedTargetById.set(m.id, target);
  }

  const rawLines = fs.readFileSync(opts.masterLedger, 'utf8').split(/\r?\n/);
  const recordsMap = new Map();

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    const raw = JSON.parse(line);
    const id = String(raw.id || '').trim();
    if (!id) throw new Error(`Empty id at line ${i + 1}`);
    if (recordsMap.has(id)) throw new Error(`Duplicate id ${id} at line ${i + 1}`);

    const sourceType = normalizeSourceType(raw.source_group || raw.source_type);
    const disposition = normalizeDisposition(raw.disposition);
    let targetServiceId = null;

    if (disposition === 'RETAINED') {
      targetServiceId = wlTargetById.get(id) || null;
      if (!targetServiceId) {
        throw new Error(`Retained item ${id} missing target_service_id in whitelist`);
      }
    } else if (disposition === 'MERGED') {
      targetServiceId =
        mergedTargetById.get(id) ||
        (raw.merged_into_id ? wlTargetById.get(raw.merged_into_id) : null) ||
        null;
      if (!targetServiceId) {
        throw new Error(`Merged item ${id} missing target_service_id`);
      }
    }

    recordsMap.set(id, {
      id,
      source_type: sourceType,
      version: String(raw.version || ''),
      disposition,
      redline_code: String(raw.redline_code || 'NONE'),
      target_service_id: targetServiceId,
      audited_at: opts.auditedAt,
      recheck_eligible: computeRecheckEligible(raw, sourceType, disposition)
    });
  }

  const res = writeStateAndMeta(recordsMap, opts.outDir, {
    run_id: 'phase1-baseline',
    audited_at: opts.auditedAt,
    added: recordsMap.size,
    updated: 0
  });
  console.log(JSON.stringify(res.meta, null, 2));
}

function upsertDelta(opts) {
  const statePath = path.join(opts.outDir, 'registry_state.jsonl.gz');
  const metaPath = path.join(opts.outDir, 'baseline_meta.json');
  if (!fs.existsSync(statePath)) {
    throw new Error(`Existing state file not found: ${statePath}`);
  }
  if (!fs.existsSync(opts.upsert)) {
    throw new Error(`Upsert file not found: ${opts.upsert}`);
  }

  const prevMeta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : null;
  const existingText = zlib.gunzipSync(fs.readFileSync(statePath)).toString('utf8');
  const recordsMap = new Map();
  for (const line of existingText.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const rec = JSON.parse(t);
    recordsMap.set(rec.id, rec);
  }

  const rawDelta = fs.readFileSync(opts.upsert, 'utf8').trim();
  let items = [];
  if (!rawDelta) {
    items = [];
  } else if (opts.upsert.toLowerCase().endsWith('.jsonl')) {
    items = rawDelta
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } else {
    try {
      const parsed = JSON.parse(rawDelta);
      if (Array.isArray(parsed)) {
        items = parsed;
      } else if (Array.isArray(parsed.results)) {
        items = parsed.results;
      } else if (Array.isArray(parsed.items)) {
        items = parsed.items;
      } else {
        items = [parsed];
      }
    } catch {
      items = rawDelta
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    }
  }

  const nowIso = new Date().toISOString();
  let added = 0;
  let updated = 0;

  for (const item of items) {
    const id = String(item.id || '').trim();
    if (!id) throw new Error('Delta outcome record missing id');
    const sourceType = normalizeSourceType(item.source_type || item.source_group || 'community');
    const disposition = normalizeDisposition(item.disposition);
    const rec = {
      id,
      source_type: sourceType,
      version: String(item.version || ''),
      disposition,
      redline_code: String(item.redline_code || (disposition === 'RETAINED' ? 'NONE' : 'R2_HOST_COUPLED_OR_INCOMPLETE')),
      target_service_id: item.target_service_id ?? null,
      audited_at: item.audited_at || nowIso,
      recheck_eligible:
        typeof item.recheck_eligible === 'boolean'
          ? item.recheck_eligible
          : computeRecheckEligible(item, sourceType, disposition)
    };
    if (recordsMap.has(id)) updated++;
    else added++;
    recordsMap.set(id, rec);
  }

  const runId = opts.runId || `monthly-${nowIso.slice(0, 7)}`;
  const res = writeStateAndMeta(
    recordsMap,
    opts.outDir,
    { run_id: runId, audited_at: nowIso, added, updated },
    prevMeta
  );
  console.log(JSON.stringify(res.meta, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    if (opts.upsert) {
      upsertDelta(opts);
    } else {
      buildFromPhase1(opts);
    }
  } catch (err) {
    console.error(`[build_baseline_state] ERROR: ${err.message}`);
    process.exit(1);
  }
}
