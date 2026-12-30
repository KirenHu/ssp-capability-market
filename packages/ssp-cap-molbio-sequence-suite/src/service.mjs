/**
 * SSP Service Adapter for ssp-cap-molbio-sequence-suite
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { smithWaterman } from './core/align.mjs';
import { gcComposition } from './core/composition.mjs';
import { designGrnas } from './core/crispr.mjs';
import { designPrimers } from './core/design.mjs';
import { fastqQcReport } from './core/fastq-qc.mjs';
import { trimFastq } from './core/fastq-trim.mjs';
import { baseCounts, enzymeCuts, MolbioInputError, normalizeSequence, reverseComplement, translateFrames } from './core/lib.mjs';
import { progressiveAlign } from './core/msa.mjs';
import { parseFasta, parseFastq } from './core/seqio.mjs';
import { exportFeatures } from './core/sequence-ops.mjs';
import { designTaqmanProbes } from './core/taqman.mjs';
import { analyzeDuplex } from './core/thermo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('analyze_dna_sequence', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      let rawSeq = args?.sequence;
      let seqName = args?.name || 'seq1';
      if (!rawSeq && args?.file_path) {
        const abs = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(abs).isDirectory()) {
          const files = fs.readdirSync(abs).filter((f) => /\.(fa|fasta|fq|fastq|gb|gbk|seq|txt)$/i.test(f));
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files };
        }
        const text = fs.readFileSync(abs, 'utf8');
        if (text.trimStart().startsWith('>')) {
          const parsed = parseFasta(text);
          if (parsed.length === 0) throw new MolbioInputError('FASTA file contains no sequences');
          seqName = parsed[0].id || seqName;
          rawSeq = parsed[0].sequence;
        } else {
          rawSeq = text;
        }
      }
      if (!rawSeq) {
        throw new MolbioInputError('Either sequence or file_path is required');
      }
      const seq = normalizeSequence(rawSeq, 'sequence');
      const counts = baseCounts(seq);
      const rc = reverseComplement(seq);
      const comp = gcComposition(seq);
      const acgtOnly = seq.replace(/[^ACGT]/g, '');
      let thermo = null;
      if (acgtOnly.length >= 2 && acgtOnly.length <= 200) {
        try { thermo = analyzeDuplex(acgtOnly); } catch { thermo = null; }
      }
      const orfs = translateFrames(seq, [1, 2, 3, -1, -2, -3], 'standard', 10);
      const circular = Boolean(args?.circular);
      const enzymes = {};
      if (Array.isArray(args?.enzymes)) {
        for (const enz of args.enzymes) {
          enzymes[enz] = enzymeCuts(seq, enz, circular);
        }
      }
      let exported = null;
      if (args?.export_format) {
        exported = exportFeatures({
          name: seqName,
          sequence: seq,
          features: Array.isArray(args.features) ? args.features : [],
          format: args.export_format,
        });
      }
      const gcCount = (seq.match(/[GC]/g) || []).length;
      const atCount = (seq.match(/[AT]/g) || []).length;
      const gcFrac = (gcCount + atCount) > 0 ? Number((gcCount / (gcCount + atCount)).toFixed(6)) : 0;
      return {
        name: seqName,
        length: seq.length,
        counts,
        gc_fraction: gcFrac,
        reverse_complement: rc,
        thermo,
        orfs,
        enzymes,
        exported,
      };
    }),

    mkTool('design_pcr_primers_and_crispr', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const mode = String(args?.mode || 'pcr').toLowerCase();
      const seq = args?.sequence;
      if (typeof seq !== 'string' || !seq.trim()) {
        throw new MolbioInputError('sequence is required');
      }
      const opts = (args?.options && typeof args.options === 'object') ? args.options : {};
      if (mode === 'crispr') return designGrnas(seq, opts);
      if (mode === 'taqman') return designTaqmanProbes(seq, opts);
      return designPrimers(seq, opts);
    }),

    mkTool('align_and_qc_sequences', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const op = String(args?.operation || '').toLowerCase();
      const opts = (args?.options && typeof args.options === 'object') ? args.options : {};

      if (op === 'align' || op === 'pairwise') {
        const seqs = Array.isArray(args?.sequences) ? args.sequences : [];
        if (seqs.length < 2) throw new MolbioInputError('pairwise align requires at least 2 sequences');
        const a = normalizeSequence(seqs[0], 'sequence_a');
        const b = normalizeSequence(seqs[1], 'sequence_b');
        return smithWaterman(a, b, opts);
      }

      if (op === 'msa') {
        const seqs = Array.isArray(args?.sequences) ? args.sequences : [];
        if (seqs.length < 2) throw new MolbioInputError('msa requires at least 2 sequences');
        const entries = seqs.map((s, i) => (typeof s === 'string' ? { id: `seq_${i + 1}`, sequence: s } : s));
        return progressiveAlign(entries);
      }

      if (op === 'fastq_qc' || op === 'fastq_trim') {
        let text = args?.fastq_text;
        if (!text && args?.file_path) {
          const abs = sandbox.resolve(args.file_path, { mustExist: true, allowRoot: false });
          text = fs.readFileSync(abs, 'utf8');
        }
        if (typeof text !== 'string' || !text.trim()) {
          throw new MolbioInputError('fastq_text or file_path is required');
        }
        const entries = parseFastq(text);
        if (op === 'fastq_qc') {
          return fastqQcReport(entries, opts);
        }
        return trimFastq(entries, {
          ...opts,
          ...(opts.max_reads !== undefined ? { maxReads: opts.max_reads } : {}),
        });
      }

      throw new MolbioInputError(`Unsupported operation: ${op} (expected align | msa | fastq_qc | fastq_trim)`);
    }),
  ];
}
