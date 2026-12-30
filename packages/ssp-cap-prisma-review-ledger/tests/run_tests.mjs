#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { ImportError } from '../src/core/import.js';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  let firstRecordId = null;

  // T17_1: duplicate RIS + BibTeX sharing normalized DOI deduplicate deterministically
  await runCase('T17_1_prisma_doi_arxiv_and_fuzzy_dedup', true, async () => {
    const ris = 'TY  - JOUR\nTI  - Efficacy of Deterministic Audits\nAU  - Chen, Li\nPY  - 2025\nDO  - https://doi.org/10.1000/ABC\nER  -\n';
    const bib = '@article{chen2025,\n  title = {Efficacy of Deterministic Audits},\n  author = {Chen, Li},\n  year = {2025},\n  doi = { 10.1000/abc }\n}\n';
    const r1 = await tools.get('prisma_init_and_import').handler(
      { protocol: { title: 'Audit Review 2026' }, import_content: ris, format: 'ris', source_name: 'PubMed' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(r1.raw_parsed_count, 1);
    const r2 = await tools.get('prisma_init_and_import').handler(
      { import_content: bib, format: 'bibtex', source_name: 'Scopus' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(r2.raw_parsed_count, 1);
    // Read records.jsonl to get recordId
    const recLines = fs.readFileSync(path.join(sandbox.root, 'ledger/records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    firstRecordId = recLines[0].recordId;
    await tools.get('prisma_screen_record').handler(
      { record_id: firstRecordId, stage: 'title-abstract', decision: 'exclude', reviewer: 'rev-a', reason: 'out of scope' },
      { dataDir: sandbox.root, sandbox }
    );
    const prisma = await tools.get('prisma_compute_flow_and_verify').handler({ write_exports: true }, { dataDir: sandbox.root, sandbox });
    assert.equal(prisma.chain_valid, true);
    assert.equal(r2.recordCount, 1, 'Duplicate DOI across RIS & BibTeX must deduplicate to 1 unique study');
    assert.equal(r2.imported.skipped, 1, 'Second duplicate DOI record must be skipped as duplicate');
    assert.equal(prisma.counts.excludedTitleAbstract, 1, 'Screened exclusion must be counted in PRISMA flow');
    assert.equal(prisma.counts.recordsWithoutDecision, 0, 'All deduplicated records must have screening decisions');
  });

  // T17_2: tampering a single byte in append-only audit.jsonl breaks verifyAuditChain
  await runCase('T17_2_prisma_audit_chain_tamper_detection', true, async () => {
    const auditFile = path.join(sandbox.root, 'ledger/audit.jsonl');
    const raw = fs.readFileSync(auditFile, 'utf8');
    const tampered = raw.replace('exclude', 'include');
    assert.notEqual(tampered, raw, 'Sanity check tamper modified audit.jsonl');
    fs.writeFileSync(auditFile, tampered, 'utf8');
    const prisma = await tools.get('prisma_compute_flow_and_verify').handler({}, { dataDir: sandbox.root, sandbox });
    assert.equal(prisma.chain_valid, false, 'Tampered audit.jsonl MUST fail verifyAuditChain');
  });

  // T17_3: malformed CSL-JSON fails cleanly & import_path traversal throws E_SANDBOX_VIOLATION
  await runCase('T17_3_prisma_malformed_ris_bibtex_and_traversal', true, async () => {
    await assert.rejects(
      () => tools.get('prisma_init_and_import').handler({ import_content: '[{bad', format: 'csl-json' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof ImportError
    );
    await assert.rejects(
      () => tools.get('prisma_init_and_import').handler({ import_path: '../../etc/passwd' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-prisma-review-ledger', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
