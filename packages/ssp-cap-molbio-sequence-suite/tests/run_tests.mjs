#!/usr/bin/env node
import assert from 'node:assert/strict';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { MolbioInputError } from '../src/core/lib.mjs';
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
  // W2C_S50_T1: degenerate IUPAC bases handled; garbage rejected with MolbioInputError
  await runCase('W2C_S50_T1_degenerate_iupac_and_invalid_bases', true, async () => {
    const res = await tools.get('analyze_dna_sequence').handler(
      { sequence: 'ATGCGTNNNNRYATGC' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.length, 16);
    assert.ok(Number.isFinite(res.gc_fraction));
    assert.ok(!JSON.stringify(res).includes('NaN'));
    await assert.rejects(
      () => tools.get('analyze_dna_sequence').handler({ sequence: '12345!@#$%' }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof MolbioInputError
    );
  });

  // W2C_S50_T2: FASTQ mismatched quality length & max_reads > maxReadsCap rejected with zero host leaks
  await runCase('W2C_S50_T2_fastq_mismatched_qual_length_and_empty', true, async () => {
    const badFq = '@r1\nATGCGTACGT\n+\nIIII\n';
    await assert.rejects(
      () => tools.get('align_and_qc_sequences').handler({ operation: 'fastq_qc', fastq_text: badFq }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof MolbioInputError
    );
    const okFq = '@r1\nATGCGTACGT\n+\nIIIIIIIIII\n';
    let caught = null;
    try {
      await tools.get('align_and_qc_sequences').handler(
        { operation: 'fastq_trim', fastq_text: okFq, options: { max_reads: 9999999 } },
        { dataDir: sandbox.root, sandbox }
      );
    } catch (e) { caught = e; }
    assert.ok(caught instanceof MolbioInputError, 'Excessive max_reads must throw MolbioInputError');
    assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(caught.message), 'Zero forbidden substring in error');
  });

  // W2C_S50_T3: GFF3 and BED feature export uses molbio-sequence-suite with zero host leaks
  await runCase('W2C_S50_T3_gff3_bed_export_zero_host_token', true, async () => {
    const gff = await tools.get('analyze_dna_sequence').handler({
      name: 'pTest1',
      sequence: 'ATGAAACCCGGGTTTTAG',
      export_format: 'gff3',
      features: [{ name: 'CDS1', type: 'CDS', start: 1, end: 18, strand: '+' }],
    }, { dataDir: sandbox.root, sandbox });
    const gffText = typeof gff.exported === 'string' ? gff.exported : (gff.exported.content ?? gff.exported.text);
    assert.ok(gffText.includes('molbio-sequence-suite'));
    assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(gffText));

    const bed = await tools.get('analyze_dna_sequence').handler({
      name: 'pTest1',
      sequence: 'ATGAAACCCGGGTTTTAG',
      export_format: 'bed',
      features: [{ name: 'CDS1', type: 'CDS', start: 1, end: 18, strand: '+' }],
    }, { dataDir: sandbox.root, sandbox });
    const bedText = typeof bed.exported === 'string' ? bed.exported : (bed.exported.content ?? bed.exported.text);
    assert.ok(bedText.includes('molbio-sequence-suite'));
    assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(bedText));
  });

  // W2C_S50_T4: 100,000-bp DP alignment rejected cleanly by cell cap before OOM
  await runCase('W2C_S50_T4_oversized_alignment_memory_cap', true, async () => {
    const huge = 'ACGT'.repeat(25000); // 100,000 bp
    await assert.rejects(
      () => tools.get('align_and_qc_sequences').handler({ operation: 'align', sequences: [huge, huge] }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof MolbioInputError && /matrix cells|limit/i.test(err.message)
    );
  });

  // Happy path: CRISPR gRNA scoring & pairwise alignment
  await runCase('happy_path_crispr_and_align', false, async () => {
    const aln = await tools.get('align_and_qc_sequences').handler(
      { operation: 'align', sequences: ['ATGCGTACGTAGCTAG', 'ATGCGTTCGTAGCTAG'] },
      { dataDir: sandbox.root, sandbox }
    );
    assert.ok(aln.score > 0);
    const cr = await tools.get('design_pcr_primers_and_crispr').handler(
      { mode: 'crispr', sequence: 'GCTAGCTAGCTAGCATGCGTACGTAGCTGGATCGGCTAGCTAGCAGG' },
      { dataDir: sandbox.root, sandbox }
    );
    assert.ok(cr && typeof cr === 'object');
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-molbio-sequence-suite', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
