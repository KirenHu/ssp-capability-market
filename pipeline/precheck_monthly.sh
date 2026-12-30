#!/usr/bin/env bash
set -euo pipefail

# SSP Capability Market — Monthly Incremental Precheck Gate (0 LLM tokens)
# Designed for `orca automations create --precheck`:
#   exit 0  -> actionable shortlist or whitelist version bump exists (trigger LLM run)
#   exit 10 -> zero surviving candidates and zero whitelist bumps (skip run, 0 LLM tokens)
#   exit 2  -> fatal script / baseline / CLI error

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

FIXTURE=""
DO_PULL=0
RUN_MONTH="$(date -u +%Y-%m)"
OUT_DIR=""
STATE_PATH="$REPO_ROOT/state/registry_state.jsonl.gz"

usage() {
  cat <<'EOF'
Usage: pipeline/precheck_monthly.sh [options]

Options:
  --fixture <path>   Run offline deterministic precheck against a fixture JSON
  --pull             Run `git pull --ff-only` in repo root before harvesting
  --out <dir>        Override output directory (default: <repo>/.monthly-run/<YYYY-MM>)
  --state <path>     Override baseline state file (default: <repo>/state/registry_state.jsonl.gz)
  -h, --help         Show this help message

Exit codes:
  0   Actionable delta found (shortlist_count > 0 || whitelist_bumps_count > 0)
  10  No actionable delta (skip LLM run, 0 tokens spent)
  2   Fatal error (missing baseline, invalid args, or script crash)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fixture)
      [[ $# -ge 2 ]] || { echo "[precheck_monthly] ERROR: --fixture requires a path" >&2; exit 2; }
      FIXTURE="$2"
      shift 2
      ;;
    --pull)
      DO_PULL=1
      shift
      ;;
    --out)
      [[ $# -ge 2 ]] || { echo "[precheck_monthly] ERROR: --out requires a directory" >&2; exit 2; }
      OUT_DIR="$2"
      shift 2
      ;;
    --state)
      [[ $# -ge 2 ]] || { echo "[precheck_monthly] ERROR: --state requires a path" >&2; exit 2; }
      STATE_PATH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[precheck_monthly] ERROR: Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[precheck_monthly] ERROR: node not found in PATH" >&2
  exit 2
fi

if [[ "$DO_PULL" -eq 1 ]]; then
  git -C "$REPO_ROOT" pull --ff-only >&2 || {
    echo "[precheck_monthly] ERROR: git pull --ff-only failed" >&2
    exit 2
  }
fi

if [[ ! -f "$STATE_PATH" ]]; then
  echo "[precheck_monthly] ERROR: Baseline state file missing: $STATE_PATH" >&2
  exit 2
fi

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$REPO_ROOT/.monthly-run/$RUN_MONTH"
fi
mkdir -p "$OUT_DIR" "$REPO_ROOT/.monthly-run"

HARVEST_ARGS=(--state "$STATE_PATH" --out "$OUT_DIR")
FILTER_ARGS=(--manifest "$OUT_DIR/delta_manifest.json" --out "$OUT_DIR")
MODE="live"

if [[ -n "$FIXTURE" ]]; then
  if [[ ! -f "$FIXTURE" ]]; then
    echo "[precheck_monthly] ERROR: Fixture file not found: $FIXTURE" >&2
    exit 2
  fi
  MODE="fixture"
  HARVEST_ARGS+=(--fixture "$FIXTURE")
  FILTER_ARGS+=(--fixture-mode)
fi

if ! node "$REPO_ROOT/pipeline/01_harvest_and_diff.mjs" "${HARVEST_ARGS[@]}" >/dev/null; then
  echo "[precheck_monthly] ERROR: Stage 1 (01_harvest_and_diff.mjs) failed" >&2
  exit 2
fi

if ! node "$REPO_ROOT/pipeline/02_static_hard_filter.mjs" "${FILTER_ARGS[@]}" >/dev/null; then
  echo "[precheck_monthly] ERROR: Stage 2 (02_static_hard_filter.mjs) failed" >&2
  exit 2
fi

SUMMARY_PATH="$REPO_ROOT/.monthly-run/last_precheck_summary.json"

set +e
node - "$REPO_ROOT" "$OUT_DIR" "$SUMMARY_PATH" "$RUN_MONTH" "$MODE" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const [repoRoot, outDir, summaryPath, runMonth, mode] = process.argv.slice(2);
const delta = JSON.parse(fs.readFileSync(path.join(outDir, 'delta_manifest.json'), 'utf8'));
const hard = JSON.parse(fs.readFileSync(path.join(outDir, 'hard_filter_results.json'), 'utf8'));
const shortlist = JSON.parse(fs.readFileSync(path.join(outDir, 'shortlist_for_llm.json'), 'utf8'));

const shortlistCount = Array.isArray(shortlist.items) ? shortlist.items.length : 0;
const whitelistBumpsCount = Number(hard.summary?.whitelist_bumps_actionable_count ?? 0);
const newAndRecheckCount = Number(shortlist.summary?.new_and_recheck_count ?? 0);

const shouldTrigger = shortlistCount > 0 || whitelistBumpsCount > 0;
const exitCode = shouldTrigger ? 0 : 10;
const decision = shouldTrigger ? 'TRIGGER_LLM_RUN' : 'SKIP_NO_DELTA_0_TOKENS';

const summary = {
  schema_version: '1.0.0',
  run_month: runMonth,
  checked_at: new Date().toISOString(),
  mode,
  out_dir: path.relative(repoRoot, outDir) || outDir,
  delta_manifest_path: path.relative(repoRoot, path.join(outDir, 'delta_manifest.json')),
  hard_filter_results_path: path.relative(repoRoot, path.join(outDir, 'hard_filter_results.json')),
  shortlist_path: path.relative(repoRoot, path.join(outDir, 'shortlist_for_llm.json')),
  baseline_total: delta.baseline_total,
  harvested_unique: delta.summary.harvested_unique,
  unchanged_skipped_count: delta.summary.unchanged_skipped_count,
  delta_evaluated_count: hard.summary.total_evaluated,
  filtered_zero_token_count: hard.summary.filtered_count,
  shortlist_count: shortlistCount,
  shortlist_new_and_recheck_count: newAndRecheckCount,
  whitelist_bumps_count: whitelistBumpsCount,
  exit_code: exitCode,
  decision
};

fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(
  `[precheck_monthly] month=${runMonth} mode=${mode} harvested=${summary.harvested_unique} ` +
    `unchanged=${summary.unchanged_skipped_count} filtered_0tok=${summary.filtered_zero_token_count} ` +
    `shortlist=${summary.shortlist_count} (new_or_recheck=${summary.shortlist_new_and_recheck_count}, ` +
    `whitelist_bumps=${summary.whitelist_bumps_count}) -> exit=${exitCode} (${decision})`
);
process.exit(exitCode);
NODE
EXIT_CODE=$?
set -e

if [[ "$EXIT_CODE" -eq 0 || "$EXIT_CODE" -eq 10 ]]; then
  exit "$EXIT_CODE"
fi
exit 2
