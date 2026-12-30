# Stage 3 Runbook: Monthly Incremental Capability Ingestion

> Triggered **only** when `pipeline/precheck_monthly.sh` exits `0` (`shortlist_count > 0 || whitelist_bumps_count > 0`).
> Never re-audit items in `unchanged_skipped`; never auto-merge the monthly PR.

## Inputs

1. `.monthly-run/last_precheck_summary.json` — locates the current month's run directory (`out_dir`).
2. `<out_dir>/shortlist_for_llm.json` — token-minimal list of surviving `brand_new`, `former_elim_recheck`, and `whitelist_version_bumps`.
3. `<out_dir>/hard_filter_results.json` — 0-token eliminated items (must also be persisted to `state/registry_state.jsonl.gz`).
4. `excel/delivery_catalog_175.json` — current active catalog of retained SSP services for horizontal deduplication.

## Execution Steps

### 1. 85-Point LLM Substitutability Gate & Horizontal Dedup

Evaluate every entry in `<out_dir>/shortlist_for_llm.json`:

- **For `brand_new` and `former_elim_recheck`:**
  1. Apply the **85-Point Native LLM Gate**: if a frontier LLM already achieves >= 85/100 without a deterministic compute/binary engine or live external system read/write loop, mark `ELIMINATED` (`R3_LLM_NATIVE_85PLUS`, `recheck_eligible: false`).
  2. Compare surviving candidates horizontally against `excel/delivery_catalog_175.json` by domain and scenario:
     - If an existing SSP service is equal or stronger -> mark `MERGED` (`R3_DUPLICATE_MERGED`, `target_service_id: "<existing-ssp-cap-id>"`, `recheck_eligible: false`).
     - If clearly net-new or strictly superior -> assign de-hosted `ssp-cap-<slug>`, classify Pool A vs Pool B and priority (`P0`/`P1`/`P2`), mark `RETAINED`.
- **For `whitelist_version_bumps`:**
  1. Diff upstream changes between `baseline_version` and `version`.
  2. Confirm zero license regression and zero new desktop/host dependencies; update the corresponding `packages/<target_service_id>/` source & vendor bundle, or keep the current pinned version if the bump is non-functional/regressive.

### 2. Package & Dual-Arch Offline Linux Verification

For every newly `RETAINED` or upgraded `packages/<service_id>/`:

1. Conform to `spec/PACKAGE_CONTRACT.md`:
   - `manifest.json` (validates against `spec/manifest.schema.json`), `README.md`, `bin/cli.mjs`, `bin/mcp.mjs`, `--data <tenant_dir>` isolation, offline `vendor/`, and `licenses/` (`LICENSE`, `THIRD_PARTY_NOTICES.txt`, `licenses/deps/*`, `licenses/recursive_deps_manifest.json` with `0` unverified dependencies).
2. Run real dual-arch offline container tests (`--network=none`) including adversarial dirty-data cases:
   ```bash
   node harness/docker_dual_arch_test.mjs --pkg-dir packages/<service_id>
   ```
3. Require `PASS` on both `linux/amd64` and `linux/arm64` receipts (`test_results/linux_amd64.json`, `test_results/linux_arm64.json`).
4. Rebuild `dist/<service_id>.tar.gz`, refresh `dist/SHA256SUMS.txt`, and update `excel/delivery_catalog_175.json` (or catalog index).

### 3. Persist All Outcomes into `state/registry_state.jsonl.gz`

Combine **both**:
- Every `FILTERED_0_TOKEN` entry from `<out_dir>/hard_filter_results.json` (`disposition: "ELIMINATED"`), and
- Every Stage 3 outcome (`RETAINED`, `MERGED`, `ELIMINATED`, plus updated versions for `whitelist_version_bumps`)

into `<out_dir>/monthly_outcomes.jsonl`, then upsert atomically:

```bash
node pipeline/build_baseline_state.mjs \
  --upsert "<out_dir>/monthly_outcomes.jsonl" \
  --run-id "monthly-$(date -u +%Y-%m)"
```

Verify `state/baseline_meta.json` reports `conservation_verified: true` (`retained + merged + eliminated === total`).

### 4. Rebuild 3-Sheet Compliance Excel

```bash
python3 pipeline/generate_compliance_excel.py \
  --strict-packaged \
  --verify-readback \
  --summary-json excel/final_delivery_summary.json
```

Verify:
- `Sheet 1 + Sheet 3 === state/baseline_meta.json.counts.total`
- `sheet1_forbidden_leaks === 0`, `sheet1_sheet2_daihe_markers === 0`, `formula_cells === 0`

### 5. Open Monthly PR & Post 1-Screen Summary (Never Auto-Merge)

1. Create branch `monthly/YYYY-MM`, commit only tracked repo updates (`state/`, `packages/`, `dist/`, `excel/`, and `README.md` if catalog counts changed). Confirm `.monthly-run/` is untracked.
2. Push branch and open PR:
   ```bash
   git checkout -b "monthly/$(date -u +%Y-%m)"
   git add state packages dist excel
   git commit -m "chore(monthly): $(date -u +%Y-%m) incremental capability market update"
   git push -u origin HEAD
   gh pr create --title "chore(monthly): $(date -u +%Y-%m) incremental capability market update" --body-file "<out_dir>/pr_summary.md"
   ```
3. Post a 1-screen summary (harvested / unchanged skipped / 0-token filtered / LLM evaluated / retained / merged / upgraded / PR link). **Stop for human review — never auto-merge.**
