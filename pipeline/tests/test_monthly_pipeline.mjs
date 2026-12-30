#!/usr/bin/env node
/**
 * Automated End-to-End Test Suite for the Monthly Incremental Ingestion Pipeline.
 *
 * Verifies:
 *   (a) state/registry_state.jsonl.gz exact 76,164 conservation (175 + 107 + 75,882 === 76,164)
 *       and state/baseline_meta.json integrity + SHA-256 match.
 *   (b) Unchanged-baseline fixture -> 0 downloads, 0 shortlist, precheck_monthly.sh exits 10.
 *   (c) Synthetic mixed delta fixture (1 unchanged baseline item, 1 clean MIT Linux Node CLI tool,
 *       1 AGPL package, 1 macOS-only package, 1 DSH-host-coupled package, 1 whitelist version bump)
 *       -> unchanged skipped, 3 bad filtered at 0 tokens with exact redlines, clean tool + bump
 *       survive in shortlist_for_llm.json, precheck_monthly.sh exits 0.
 *   (d) Former eliminated fixable item (recheck_eligible=true) bumping version routes to
 *       former_elim_recheck, while permanent non-starter (recheck_eligible=false) bumping version
 *       stays skipped; real local-dir audit catches AGPL via audit_package.mjs offline.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const STATE_GZ = path.join(REPO_ROOT, 'state', 'registry_state.jsonl.gz');
const BASELINE_META = path.join(REPO_ROOT, 'state', 'baseline_meta.json');
const PRECHECK_SH = path.join(REPO_ROOT, 'pipeline', 'precheck_monthly.sh');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    console.error(`[FAIL] ${name}: ${err.message}`);
    throw err;
  }
}

function runPrecheck(args) {
  return spawnSync('bash', [PRECHECK_SH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000
  });
}

// ---------------------------------------------------------------------------
// Load baseline state once for assertions and picking real fixture records
// ---------------------------------------------------------------------------
let records = [];
let sampleRetained = null;
let sampleMerged = null;
let sampleElimPermanent = null;
let sampleElimRecheckable = null;

test('(a) state/registry_state.jsonl.gz exact 76,164 conservation & baseline_meta.json integrity', () => {
  assert.ok(fs.existsSync(STATE_GZ), 'state/registry_state.jsonl.gz must exist');
  assert.ok(fs.existsSync(BASELINE_META), 'state/baseline_meta.json must exist');

  const gzBuf = fs.readFileSync(STATE_GZ);
  const gzSha = crypto.createHash('sha256').update(gzBuf).digest('hex');
  const meta = JSON.parse(fs.readFileSync(BASELINE_META, 'utf8'));
  assert.equal(meta.state_file_sha256, gzSha, 'baseline_meta.json SHA-256 must match registry_state.jsonl.gz');

  const rawBuf = zlib.gunzipSync(gzBuf);
  const rawSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  assert.equal(meta.uncompressed_sha256, rawSha, 'uncompressed SHA-256 must match');

  const lines = rawBuf.toString('utf8').trim().split('\n');
  assert.equal(lines.length, 76164, 'must contain exact 76,164 lines');

  const ids = new Set();
  const dispCounts = { RETAINED: 0, MERGED: 0, ELIMINATED: 0 };
  const srcCounts = { official: 0, community: 0 };
  let recheckTrueElim = 0;
  let recheckFalseElim = 0;

  records = lines.map((line) => {
    const rec = JSON.parse(line);
    assert.ok(typeof rec.id === 'string' && rec.id.length > 0, 'id must be non-empty string');
    assert.ok(!ids.has(rec.id), `duplicate id found: ${rec.id}`);
    ids.add(rec.id);

    assert.ok(rec.source_type === 'official' || rec.source_type === 'community', `invalid source_type: ${rec.source_type}`);
    srcCounts[rec.source_type]++;

    assert.ok(rec.disposition in dispCounts, `invalid disposition: ${rec.disposition}`);
    dispCounts[rec.disposition]++;

    assert.equal(typeof rec.version, 'string');
    assert.equal(typeof rec.redline_code, 'string');
    assert.equal(typeof rec.audited_at, 'string');
    assert.equal(typeof rec.recheck_eligible, 'boolean');

    if (rec.disposition === 'RETAINED' || rec.disposition === 'MERGED') {
      assert.ok(
        typeof rec.target_service_id === 'string' && rec.target_service_id.startsWith('ssp-cap-'),
        `retained/merged ${rec.id} must have valid ssp-cap-* target_service_id`
      );
      if (rec.disposition === 'RETAINED' && !sampleRetained && /^\d+\.\d+\.\d+$/.test(rec.version)) {
        sampleRetained = rec;
      }
      if (rec.disposition === 'MERGED' && !sampleMerged) {
        sampleMerged = rec;
      }
    } else {
      assert.equal(rec.target_service_id, null, `eliminated ${rec.id} must have target_service_id === null`);
      if (rec.redline_code === 'R3_PLATFORM_BASE_OR_LLM_NATIVE' || rec.redline_code === 'R3_LLM_NATIVE_85PLUS') {
        assert.equal(rec.recheck_eligible, false, `permanent non-starter ${rec.id} must have recheck_eligible=false`);
      }
      if (rec.recheck_eligible) {
        recheckTrueElim++;
        if (!sampleElimRecheckable && rec.redline_code === 'R1_LICENSE' && /^\d+\.\d+\.\d+$/.test(rec.version)) {
          sampleElimRecheckable = rec;
        }
      } else {
        recheckFalseElim++;
        if (
          !sampleElimPermanent &&
          rec.redline_code === 'R3_PLATFORM_BASE_OR_LLM_NATIVE' &&
          rec.source_type === 'community' &&
          /^\d+\.\d+\.\d+$/.test(rec.version)
        ) {
          sampleElimPermanent = rec;
        }
      }
    }
    return rec;
  });

  assert.equal(ids.size, 76164);
  assert.equal(dispCounts.RETAINED, 175, 'must have exact 175 retained');
  assert.equal(dispCounts.MERGED, 107, 'must have exact 107 merged');
  assert.equal(dispCounts.ELIMINATED, 75882, 'must have exact 75,882 eliminated');
  assert.equal(dispCounts.RETAINED + dispCounts.MERGED + dispCounts.ELIMINATED, 76164);
  assert.equal(srcCounts.official, 616, 'must have exact 616 official');
  assert.equal(srcCounts.community, 75548, 'must have exact 75,548 community');
  assert.ok(recheckTrueElim > 1000, 'fixable eliminated items must have recheck_eligible=true');
  assert.ok(recheckFalseElim > 50000, 'permanent non-starters must have recheck_eligible=false');

  assert.equal(meta.counts.total, 76164);
  assert.equal(meta.counts.retained, 175);
  assert.equal(meta.counts.merged, 107);
  assert.equal(meta.counts.eliminated, 75882);
  assert.equal(meta.counts.conservation_verified, true);
  assert.ok(sampleRetained && sampleMerged && sampleElimPermanent && sampleElimRecheckable);
});

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ssp-monthly-test-'));

try {
  // -------------------------------------------------------------------------
  // (b) Unchanged-baseline fixture -> 0 downloads, 0 shortlist, exit 10
  // -------------------------------------------------------------------------
  test('(b) Unchanged-baseline fixture -> 0 shortlist, precheck_monthly.sh exits 10', () => {
    const outDir = path.join(tmpRoot, 'run-unchanged');
    const fixturePath = path.join(tmpRoot, 'fixture_unchanged.json');
    const fixtureItems = [
      { id: sampleRetained.id, version: sampleRetained.version, license: 'MIT', description: 'Unchanged retained' },
      { id: sampleMerged.id, version: sampleMerged.version, license: 'MIT', description: 'Unchanged merged' },
      { id: sampleElimPermanent.id, version: sampleElimPermanent.version, license: 'MIT', description: 'Unchanged elim' },
      // Permanent non-starter bumping version must STILL be skipped at 0 tokens!
      { id: sampleElimPermanent.id, version: '99.0.0', license: 'MIT', description: 'Permanent non-starter bump' }
    ];
    // Use 3 distinct unchanged IDs + 1 distinct permanent non-starter bump
    const distinctPerm = records.find(
      (r) =>
        r.disposition === 'ELIMINATED' &&
        r.recheck_eligible === false &&
        r.id !== sampleElimPermanent.id &&
        /^\d+\.\d+\.\d+$/.test(r.version)
    );
    fixtureItems[3] = {
      id: distinctPerm.id,
      version: '99.0.0',
      license: 'MIT',
      description: 'Permanent non-starter bumped version'
    };

    fs.writeFileSync(fixturePath, JSON.stringify({ items: fixtureItems }, null, 2), 'utf8');

    const res = runPrecheck(['--fixture', fixturePath, '--out', outDir]);
    assert.equal(res.status, 10, `expected exit code 10, got ${res.status} (stderr: ${res.stderr})`);
    assert.match(res.stdout, /SKIP_NO_DELTA_0_TOKENS/);

    const delta = JSON.parse(fs.readFileSync(path.join(outDir, 'delta_manifest.json'), 'utf8'));
    const hard = JSON.parse(fs.readFileSync(path.join(outDir, 'hard_filter_results.json'), 'utf8'));
    const shortlist = JSON.parse(fs.readFileSync(path.join(outDir, 'shortlist_for_llm.json'), 'utf8'));
    const summary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.monthly-run', 'last_precheck_summary.json'), 'utf8'));

    assert.equal(delta.summary.harvested_unique, 4);
    assert.equal(delta.summary.unchanged_skipped_count, 4);
    assert.equal(delta.summary.unchanged_skipped_by_reason.same_or_older_version, 3);
    assert.equal(delta.summary.unchanged_skipped_by_reason.permanent_non_starter_bump, 1);
    assert.equal(delta.summary.delta_to_filter_count, 0);
    assert.equal(hard.summary.total_evaluated, 0);
    assert.equal(shortlist.items.length, 0);
    assert.equal(summary.exit_code, 10);
    assert.equal(summary.shortlist_count, 0);
  });

  // -------------------------------------------------------------------------
  // (c) Synthetic mixed delta fixture (exact 6 items) -> exits 0
  // -------------------------------------------------------------------------
  test('(c) Synthetic mixed delta fixture -> unchanged skipped, 3 bad filtered at 0 tokens, clean tool + bump survive, exit 0', () => {
    const outDir = path.join(tmpRoot, 'run-mixed');
    const fixturePath = path.join(tmpRoot, 'fixture_mixed.json');

    // Pick a second distinct retained record for the unchanged baseline item
    const unchangedBaselineItem = records.find(
      (r) => r.disposition === 'RETAINED' && r.id !== sampleRetained.id && /^\d+\.\d+\.\d+$/.test(r.version)
    );
    assert.ok(unchangedBaselineItem, 'need a second retained item for unchanged slot');

    const bumpedVersion = (() => {
      const [maj, min, pat] = sampleRetained.version.split('.').map(Number);
      return `${maj}.${min + 1}.${pat}`;
    })();

    const fixtureItems = [
      // 1. Unchanged baseline item -> must be skipped in Stage 1, NEVER evaluated in Stage 2
      {
        id: unchangedBaselineItem.id,
        source_type: 'community',
        version: unchangedBaselineItem.version,
        license: 'MIT',
        description: 'Already audited at this exact version'
      },
      // 2. Clean MIT Linux Node CLI tool (brand_new) -> must survive into shortlist_for_llm.json
      {
        id: 'npm:synthetic-clean-invoice-cli',
        source_type: 'community',
        name: 'synthetic-clean-invoice-cli',
        version: '1.2.0',
        license: 'MIT',
        os: ['linux', 'darwin'],
        bin: { 'invoice-cli': './bin/cli.mjs' },
        executable_code_loc: 420,
        dependencies: { 'fast-xml-parser': '^5.3.5' },
        dependencies_licenses: { 'fast-xml-parser': 'MIT' },
        description: 'Standalone Linux Node CLI for deterministic OFD/XML invoice reconciliation'
      },
      // 3. AGPL package (brand_new) -> filtered at 0 tokens with R1_LICENSE
      {
        id: 'npm:synthetic-agpl-pdf-tool',
        source_type: 'community',
        name: 'synthetic-agpl-pdf-tool',
        version: '2.0.0',
        license: 'AGPL-3.0-only',
        bin: { 'agpl-pdf': './cli.js' },
        executable_code_loc: 300,
        description: 'PDF table parser licensed under AGPL-3.0'
      },
      // 4. macOS-only package (brand_new) -> filtered at 0 tokens with R4_NOT_LINUX_HEADLESS
      {
        id: 'npm:synthetic-macos-applescript-helper',
        source_type: 'community',
        name: 'synthetic-macos-applescript-helper',
        version: '0.5.0',
        license: 'MIT',
        os: ['darwin'],
        system_binaries: ['osascript'],
        executable_code_loc: 180,
        description: 'Automates local macOS Keynote and Finder via osascript'
      },
      // 5. DSH-host-coupled package (brand_new) -> filtered at 0 tokens with R2_HOST_COUPLED_OR_INCOMPLETE
      {
        id: 'npm:synthetic-dsh-sidebar-host-widget',
        source_type: 'community',
        name: 'synthetic-dsh-sidebar-host-widget',
        version: '1.0.0',
        license: 'MIT',
        dsh_client_ui: true,
        host_coupled: true,
        dependencies: { '@deepseek-ai/dsh-client-ui': '^0.4.0' },
        description: 'DSH host sidebar theme widget and client slot'
      },
      // 6. Whitelist version bump (RETAINED upstream ID with newer clean MIT version) -> must survive!
      {
        id: sampleRetained.id,
        source_type: 'community',
        version: bumpedVersion,
        license: 'MIT',
        os: ['linux'],
        bin: { tool: './bin/cli.mjs' },
        executable_code_loc: 900,
        description: 'Clean upstream patch release for retained SSP capability'
      }
    ];

    fs.writeFileSync(fixturePath, JSON.stringify({ items: fixtureItems }, null, 2), 'utf8');

    const res = runPrecheck(['--fixture', fixturePath, '--out', outDir]);
    assert.equal(res.status, 0, `expected exit code 0, got ${res.status} (stderr: ${res.stderr})`);
    assert.match(res.stdout, /TRIGGER_LLM_RUN/);

    const delta = JSON.parse(fs.readFileSync(path.join(outDir, 'delta_manifest.json'), 'utf8'));
    const hard = JSON.parse(fs.readFileSync(path.join(outDir, 'hard_filter_results.json'), 'utf8'));
    const shortlist = JSON.parse(fs.readFileSync(path.join(outDir, 'shortlist_for_llm.json'), 'utf8'));
    const summary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.monthly-run', 'last_precheck_summary.json'), 'utf8'));

    // Stage 1 diff assertions
    assert.equal(delta.summary.harvested_unique, 6);
    assert.equal(delta.summary.unchanged_skipped_count, 1);
    assert.ok(delta.unchanged_skipped_ids.includes(unchangedBaselineItem.id));
    assert.equal(delta.summary.brand_new_count, 4);
    assert.equal(delta.summary.whitelist_version_bumps_count, 1);
    assert.equal(delta.summary.conservation_verified, true);

    // Stage 2 hard filter assertions (unchanged item NEVER processed!)
    assert.equal(hard.summary.total_evaluated, 5);
    assert.equal(hard.summary.filtered_count, 3);
    assert.equal(hard.summary.passed_count, 2);
    assert.equal(hard.summary.conservation_verified, true);

    const byId = new Map(hard.results.map((r) => [r.id, r]));
    assert.equal(byId.has(unchangedBaselineItem.id), false, 'unchanged item must NEVER be processed by Stage 2');

    assert.equal(byId.get('npm:synthetic-agpl-pdf-tool').status, 'FILTERED_0_TOKEN');
    assert.equal(byId.get('npm:synthetic-agpl-pdf-tool').redline_code, 'R1_LICENSE');

    assert.equal(byId.get('npm:synthetic-macos-applescript-helper').status, 'FILTERED_0_TOKEN');
    assert.equal(byId.get('npm:synthetic-macos-applescript-helper').redline_code, 'R4_NOT_LINUX_HEADLESS');

    assert.equal(byId.get('npm:synthetic-dsh-sidebar-host-widget').status, 'FILTERED_0_TOKEN');
    assert.equal(byId.get('npm:synthetic-dsh-sidebar-host-widget').redline_code, 'R2_HOST_COUPLED_OR_INCOMPLETE');

    // Shortlist assertions (exact 2 survivors: clean tool + whitelist bump)
    assert.equal(shortlist.items.length, 2);
    const slIds = new Set(shortlist.items.map((x) => x.id));
    assert.ok(slIds.has('npm:synthetic-clean-invoice-cli'), 'clean MIT tool must survive in shortlist');
    assert.ok(slIds.has(sampleRetained.id), 'whitelist version bump must survive in shortlist');

    const bumpEntry = shortlist.items.find((x) => x.id === sampleRetained.id);
    assert.equal(bumpEntry.bucket, 'whitelist_version_bumps');
    assert.equal(bumpEntry.baseline_version, sampleRetained.version);
    assert.equal(bumpEntry.version, bumpedVersion);
    assert.equal(bumpEntry.target_service_id, sampleRetained.target_service_id);

    // Precheck summary assertions
    assert.equal(summary.exit_code, 0);
    assert.equal(summary.shortlist_count, 2);
    assert.equal(summary.shortlist_new_and_recheck_count, 1);
    assert.equal(summary.whitelist_bumps_count, 1);
  });

  // -------------------------------------------------------------------------
  // (d) Former eliminated fixable item recheck + offline local_dir deep audit
  // -------------------------------------------------------------------------
  test('(d) Fixable eliminated bump routes to former_elim_recheck & local_dir invokes audit_package.mjs offline', () => {
    const outDir = path.join(tmpRoot, 'run-recheck');
    const fixturePath = path.join(tmpRoot, 'fixture_recheck.json');

    // Create a local directory with valid MIT LICENSE + real standalone Node CLI code
    const localPkgDir = path.join(tmpRoot, 'local-clean-pkg');
    fs.mkdirSync(localPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(localPkgDir, 'package.json'),
      JSON.stringify(
        {
          name: 'recheck-fixed-pkg',
          version: '9.9.9',
          license: 'MIT',
          bin: { 'recheck-cli': './index.mjs' }
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      path.join(localPkgDir, 'LICENSE'),
      'MIT License\n\nCopyright (c) 2026 Example\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction.\n'
    );
    fs.writeFileSync(
      path.join(localPkgDir, 'index.mjs'),
      `#!/usr/bin/env node\nimport fs from 'node:fs';\nexport function parseCsv(text) {\n  return text.trim().split('\\n').map(r => r.split(','));\n}\nexport function reconcile(a, b) {\n  const setB = new Set(b);\n  return a.filter(x => !setB.has(x));\n}\nfor (let i = 0; i < 40; i++) {\n  // deterministic business parser stub\n}\nif (process.argv[2]) {\n  console.log(JSON.stringify(parseCsv(fs.readFileSync(process.argv[2], 'utf8'))));\n}\n`
    );

    const fixtureItems = [
      {
        id: sampleElimRecheckable.id,
        source_type: 'community',
        version: '99.0.0',
        license: 'MIT',
        local_dir: localPkgDir,
        bin: { 'recheck-cli': './index.mjs' },
        executable_code_loc: 60,
        description: 'Previously missing LICENSE, now fixed in v99.0.0 with MIT LICENSE file and standalone CLI'
      }
    ];
    fs.writeFileSync(fixturePath, JSON.stringify({ items: fixtureItems }, null, 2), 'utf8');

    const res = runPrecheck(['--fixture', fixturePath, '--out', outDir]);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status} (stderr: ${res.stderr})`);

    const delta = JSON.parse(fs.readFileSync(path.join(outDir, 'delta_manifest.json'), 'utf8'));
    const hard = JSON.parse(fs.readFileSync(path.join(outDir, 'hard_filter_results.json'), 'utf8'));

    assert.equal(delta.summary.former_elim_recheck_count, 1);
    assert.equal(hard.results.length, 1);
    assert.equal(hard.results[0].bucket, 'former_elim_recheck');
    assert.equal(hard.results[0].deep_audit_ran, true, 'local_dir must run audit_package.mjs deep audit');
    assert.equal(hard.results[0].status, 'PASS_TO_LLM');
  });

  // -------------------------------------------------------------------------
  // (e) Multi-line .jsonl --upsert regression test + regressed whitelist bump
  // -------------------------------------------------------------------------
  test('(e) Multi-line .jsonl --upsert updates temp state & regressed whitelist bump keeps KEEP_PINNED_RETAINED', () => {
    // Part 1: Regressed whitelist bump (switches to AGPL) -> BUMP_REGRESSION_BLOCKED + KEEP_PINNED_RETAINED
    const outDir = path.join(tmpRoot, 'run-bump-regress');
    const regFixturePath = path.join(tmpRoot, 'fixture_bump_regress.json');
    const regBumpVer = (() => {
      const [maj, min, pat] = sampleRetained.version.split('.').map(Number);
      return `${maj + 1}.${min}.${pat}`;
    })();
    fs.writeFileSync(
      regFixturePath,
      JSON.stringify({
        items: [
          {
            id: sampleRetained.id,
            source_type: 'community',
            version: regBumpVer,
            license: 'AGPL-3.0-only',
            description: 'Regressed upstream major version switched to AGPL'
          }
        ]
      }),
      'utf8'
    );
    const preRes = runPrecheck(['--fixture', regFixturePath, '--out', outDir]);
    assert.equal(preRes.status, 0, 'regressed whitelist bump alerts Stage 3');
    const hardReg = JSON.parse(fs.readFileSync(path.join(outDir, 'hard_filter_results.json'), 'utf8'));
    assert.equal(hardReg.results[0].status, 'BUMP_REGRESSION_BLOCKED');
    assert.equal(hardReg.results[0].disposition_if_persisted, 'KEEP_PINNED_RETAINED');

    // Part 2: Multi-line .jsonl upsert on temp copy of state/
    const tmpStateDir = path.join(tmpRoot, 'tmp-state');
    fs.mkdirSync(tmpStateDir, { recursive: true });
    fs.copyFileSync(STATE_GZ, path.join(tmpStateDir, 'registry_state.jsonl.gz'));
    fs.copyFileSync(BASELINE_META, path.join(tmpStateDir, 'baseline_meta.json'));

    const upsertJsonl = path.join(tmpRoot, 'monthly_outcomes.jsonl');
    const deltaLines = [
      JSON.stringify({
        id: 'npm:synthetic-monthly-new-elim',
        source_type: 'community',
        version: '1.0.0',
        disposition: 'ELIMINATED',
        redline_code: 'R1_LICENSE',
        target_service_id: null,
        recheck_eligible: false
      }),
      JSON.stringify({
        id: sampleElimRecheckable.id,
        source_type: 'community',
        version: '99.0.0',
        disposition: 'ELIMINATED',
        redline_code: 'R1_LICENSE',
        target_service_id: null,
        recheck_eligible: true
      })
    ].join('\n') + '\n';
    fs.writeFileSync(upsertJsonl, deltaLines, 'utf8');

    const upsertRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'pipeline', 'build_baseline_state.mjs'),
        '--upsert',
        upsertJsonl,
        '--run-id',
        'monthly-2026-12-test',
        '--out-dir',
        tmpStateDir
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(upsertRes.status, 0, `multi-line jsonl upsert failed: ${upsertRes.stderr}`);

    const updatedMeta = JSON.parse(fs.readFileSync(path.join(tmpStateDir, 'baseline_meta.json'), 'utf8'));
    assert.equal(updatedMeta.counts.total, 76165, '1 added + 1 updated => 76,165 total');
    assert.equal(updatedMeta.counts.eliminated, 75883);
    assert.equal(updatedMeta.counts.conservation_verified, true);
    assert.equal(updatedMeta.last_monthly_run, 'monthly-2026-12-test');
    const lastHist = updatedMeta.history[updatedMeta.history.length - 1];
    assert.equal(lastHist.added, 1);
    assert.equal(lastHist.updated, 1);
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nALL ${passed} MONTHLY PIPELINE TESTS PASSED.`);
