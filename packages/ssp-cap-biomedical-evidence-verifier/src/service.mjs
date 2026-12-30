/**
 * SSP Service Adapter for ssp-cap-biomedical-evidence-verifier
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BioHttpClient } from './core/lib/types/biohttp.js';
import { extractIdentifiers, scanReport } from './core/lib/types/decompose.js';
import {
  titleSimilarity,
  verifyDoi,
  verifyGds,
  verifyPatent,
  verifyPmid,
  verifySra,
  verifyTrial,
  verifyUniprot,
} from './core/lib/types/evidence.js';
import { JobStore, jobStats } from './core/lib/types/ledger.js';
import { finalizeJob, startVerification, stepJob } from './core/lib/types/workflow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function validateJobId(jobId) {
  const id = String(jobId ?? '').trim();
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(id) || id.includes('..')) {
    const err = new Error(`Invalid job_id: ${jobId}`);
    err.code = 'E_SANDBOX_VIOLATION';
    throw err;
  }
  return id;
}

function readReportContent(input, sandbox) {
  if (typeof input.report_path === 'string' && input.report_path.trim() !== '' && input.report_path.trim() !== '.') {
    const abs = sandbox.resolve(input.report_path, { mustExist: true });
    sandbox.assertNoSymlinkEscape(abs);
    const st = fs.statSync(abs);
    if (st.isFile()) return fs.readFileSync(abs, 'utf8');
  }
  return typeof input.report_text === 'string' ? input.report_text : '';
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('biomed_scan_and_verify_claims', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = input.action || 'scan_report';
      const ledgerDir = sandbox.resolve('bio-ledger', { mustExist: false });
      const workDir = sandbox.resolve('bio-reports', { mustExist: false });
      const store = new JobStore(ledgerDir);

      const contactEmail = String(input.contact_email ?? process.env.CONTACT_EMAIL ?? '');
      const ncbiApiKey = String(input.ncbi_api_key ?? process.env.NCBI_API_KEY ?? '');
      const patentsApiKey = String(input.patents_api_key ?? process.env.PATENTSVIEW_API_KEY ?? '');
      const registryBaseOverrides =
        input.registry_overrides && typeof input.registry_overrides === 'object' ? input.registry_overrides : undefined;

      const client = new BioHttpClient({
        contactEmail,
        maxRetries: input.max_retries ?? 3,
        timeoutMs: input.timeout_ms ?? 15000,
        registryBaseOverrides,
      });
      const ncbi = { apiKey: ncbiApiKey };

      if (action === 'scan_report') {
        const text = readReportContent(input, sandbox);
        const scan = sandbox.sanitizeUntrustedText(text, { field: 'report_text' });
        const claims = text.trim() ? scanReport(text) : [];
        const allIdentifiers = text.trim() ? extractIdentifiers(text) : {};
        return {
          ok: true,
          action,
          data: {
            ledger_dir: sandbox.toRelative(ledgerDir),
            claim_count: claims.length,
            identifiers_summary: allIdentifiers,
            claims,
          },
          prompt_injection_flags: scan.flagged ? scan.flags : [],
        };
      }

      if (action === 'verify_identifier') {
        const idType = String(input.id_type || '').toLowerCase();
        const identifier = String(input.identifier || '').trim();
        if (!idType || !identifier) {
          const err = new Error('verify_identifier 需要提供 id_type 与 identifier');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }
        const expectedTitle = typeof input.expected_title === 'string' && input.expected_title.trim() ? input.expected_title.trim() : undefined;
        let result;
        if (idType === 'doi') {
          result = await verifyDoi(client, { doi: identifier, expectedTitle });
        } else if (idType === 'pmid') {
          result = await verifyPmid(client, ncbi, { pmid: identifier, expectedTitle });
        } else if (idType === 'nct') {
          result = await verifyTrial(client, { nctId: identifier });
        } else if (idType === 'uniprot') {
          result = await verifyUniprot(client, { accession: identifier });
        } else if (idType === 'geo') {
          result = await verifyGds(client, ncbi, { accession: identifier, expectedTitle });
        } else if (idType === 'sra') {
          result = await verifySra(client, ncbi, { accession: identifier });
        } else if (idType === 'patent') {
          result = await verifyPatent(client, { patent: identifier, apiKey: patentsApiKey });
        } else {
          const err = new Error(`不支持的 id_type：${idType}`);
          err.code = 'E_INVALID_INPUT';
          throw err;
        }

        const retracted = Boolean(result.record?.retractedOrConcernFlagged);
        const sim = expectedTitle && result.record?.title ? titleSimilarity(expectedTitle, result.record.title) : null;
        const effectiveStatus = retracted ? 'retracted_failed' : result.status;
        return {
          ok: effectiveStatus === 'verified' || effectiveStatus === 'skipped',
          action,
          data: {
            id_type: idType,
            identifier,
            retracted,
            effective_status: effectiveStatus,
            title_similarity: sim ? Math.round(sim.jaccard * 1000) / 1000 : null,
            result,
          },
          prompt_injection_flags: [],
        };
      }

      if (action === 'run_verification_job') {
        const text = readReportContent(input, sandbox);
        if (!text.trim()) {
          const err = new Error('run_verification_job 需要提供非空 report_text 或 report_path');
          err.code = 'E_INVALID_INPUT';
          throw err;
        }
        const scan = sandbox.sanitizeUntrustedText(text, { field: 'report_text' });
        const deps = { client, ncbi, patentsApiKey, workDir };
        const job = await startVerification(store, deps, {
          report: text,
          reportName: typeof input.report_path === 'string' ? path.basename(input.report_path) : 'inline-report',
          semanticChecks: false,
        });
        let guard = 0;
        while (guard < 200) {
          guard += 1;
          const step = await stepJob(store, deps, job.jobId);
          if (step.finished) break;
        }
        const finalized = await finalizeJob(store, deps, job.jobId);
        const latest = await store.get(job.jobId);
        return {
          ok: true,
          action,
          data: {
            job_id: job.jobId,
            status: latest.status,
            stats: jobStats(latest),
            ledger_file: sandbox.toRelative(store.pathFor(job.jobId)),
            annotated_report_path: sandbox.toRelative(finalized.annotatedPath),
            verification_report_path: sandbox.toRelative(finalized.reportPath),
            claims: latest.claims,
          },
          prompt_injection_flags: scan.flagged ? scan.flags : [],
        };
      }

      if (action === 'get_job_report') {
        const jobId = validateJobId(input.job_id);
        const job = await store.get(jobId);
        if (!job) {
          return { ok: false, action, data: { job_id: jobId, found: false }, prompt_injection_flags: [] };
        }
        return {
          ok: true,
          action,
          data: {
            job_id: job.jobId,
            found: true,
            status: job.status,
            stats: jobStats(job),
            claims: job.claims,
          },
          prompt_injection_flags: [],
        };
      }

      const err = new Error(`不支持的 action：${action}`);
      err.code = 'E_INVALID_INPUT';
      throw err;
    }),
  ];
}
