import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { evaluateAssertions } from './core/src/host/assertions.js';
import { buildContractMarkdown } from './core/src/host/contract-doc.js';
import { parseCurl } from './core/src/host/curl.js';
import { executeRequest, validateUrl } from './core/src/host/engine.js';
import { createFlow, getRunReport, runFlow, runSuite } from './core/src/host/flows.js';
import { renderHtmlReport } from './core/src/host/report-html.js';
import { createEnvironment, createRequest, ensureProjectByCwd } from './core/src/host/service.js';
import { loadStore, normalizeRequest } from './core/src/host/store.js';
import { buildWorkspaceExport, serializeWorkspaceExport } from './core/src/host/workspace-export.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertBalancedQuotes(cmd) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  if (quote) {
    const err = new Error(`Malformed cURL command: unclosed ${quote} quote`);
    err.code = 'E_MALFORMED_CURL';
    throw err;
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'api_regression_run_suite',
      description: map.api_regression_run_suite.description,
      inputSchema: map.api_regression_run_suite.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedOutPath = null;
        if (typeof input.out_path === 'string' && input.out_path.length > 0) {
          resolvedOutPath = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: true });
        }

        process.env.SSP_API_RUNNER_DATA_DIR = dataDir;
        process.env.SSP_API_RUNNER_ALLOW_PRIVATE_NETWORK = '1';

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { store_ready: true, sandbox_root: '.' },
          };
        }

        if (action === 'parse_curl') {
          const cmd = String(input.curl_command || '').trim();
          if (!cmd) {
            const err = new Error('curl_command is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          assertBalancedQuotes(cmd);
          const parsed = parseCurl(cmd);
          return { ok: true, action, data: { parsed: parsed?.request || parsed, warnings: parsed?.warnings || [] } };
        }

        const { project } = await ensureProjectByCwd(dataDir);

        if (action === 'run_request') {
          const req = input.request && typeof input.request === 'object' ? input.request : {};
          const rawUrl = String(req.url || '').trim();
          validateUrl(rawUrl);
          const store = loadStore();
          const normReq = normalizeRequest({
            projectId: project.id,
            name: req.name || rawUrl,
            method: req.method || 'GET',
            url: rawUrl,
            headers: req.headers || [],
            body: req.body || { mode: 'none', text: '' },
            assertions: req.assertions || [],
          });
          const res = await executeRequest({
            request: normReq,
            store,
            projectId: project.id,
            timeoutMs: Number(req.timeoutMs) || 10000,
            allowPrivateNetwork: true,
          });
          const resp = res.response || {};
          const assertions = res.assertions || { passed: 0, failed: 0, total: 0, results: [] };
          const assertionsPassed = Array.isArray(assertions.results)
            ? assertions.results.every((r) => r.passed === true)
            : Boolean(res.ok);

          let htmlWritten = null;
          if (resolvedOutPath && input.out_path !== '.') {
            const reportObj = {
              generatedAt: new Date().toISOString(),
              run: {
                id: 'single-req-run',
                targetKind: 'flow',
                name: normReq.name,
                status: assertionsPassed ? 'passed' : 'failed',
              },
              steps: [{
                name: normReq.name,
                method: normReq.method,
                url: rawUrl,
                status: assertionsPassed ? 'passed' : 'failed',
                response: { status: resp.status, statusText: resp.statusText, ms: resp.ms, body: resp.bodyText || '' },
                assertions: assertions.results || [],
              }],
            };
            const html = renderHtmlReport(reportObj);
            const outFile = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
            fs.mkdirSync(path.dirname(outFile), { recursive: true });
            fs.writeFileSync(outFile, html, 'utf8');
            htmlWritten = path.relative(dataDir, outFile);
          }

          const pi = sanitizeUntrustedText(resp.bodyText || '');
          return {
            ok: true,
            action,
            data: {
              status: resp.status,
              status_text: resp.statusText,
              ms: resp.ms,
              body_text: resp.bodyText,
              headers: resp.headers,
              assertions: { ...assertions, passed: assertionsPassed },
              ...(htmlWritten ? { report_path: htmlWritten } : {}),
            },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'run_suite') {
          if (Array.isArray(input.requests_seed) && input.requests_seed.length > 0) {
            const createdIds = [];
            for (const r of input.requests_seed) {
              validateUrl(String(r.url || ''));
              const saved = await createRequest({
                projectRef: project.id,
                cwd: dataDir,
                onDuplicate: 'rename',
                input: {
                  name: r.name || r.url,
                  method: r.method || 'GET',
                  url: r.url,
                  headers: r.headers || [],
                  body: r.body || { mode: 'none', text: '' },
                  assertions: r.assertions || [],
                  extractors: r.extractors || [],
                },
              });
              createdIds.push(saved.request.id);
            }
            const createdFlow = await createFlow({
              projectRef: project.id,
              cwd: dataDir,
              input: {
                name: input.suite_id || 'default-flow',
                steps: createdIds.map((rid, idx) => ({
                  requestId: rid,
                  name: input.requests_seed[idx].name || `step-${idx + 1}`,
                  extractors: input.requests_seed[idx].extractors || [],
                  assertions: input.requests_seed[idx].assertions || [],
                })),
              },
            });
            const runRaw = await runFlow({ flowId: createdFlow.flow.id, allowPrivateNetwork: true });
            const run = runRaw?.run || runRaw;
            let reportPath = null;
            if (resolvedOutPath && input.out_path !== '.') {
              const report = getRunReport(run.id, 'html');
              const outFile = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
              fs.mkdirSync(path.dirname(outFile), { recursive: true });
              fs.writeFileSync(outFile, typeof report === 'string' ? report : renderHtmlReport(report), 'utf8');
              reportPath = path.relative(dataDir, outFile);
            }
            return { ok: true, action, data: { flow_id: createdFlow.flow.id, run, ...(reportPath ? { report_path: reportPath } : {}) } };
          }

          if (!input.suite_id) {
            throw new Error('suite_id or requests_seed is required for run_suite');
          }
          const run = await runSuite({ suiteId: input.suite_id, allowPrivateNetwork: true });
          return { ok: true, action, data: { run } };
        }

        if (action === 'export_workspace') {
          if (Array.isArray(input.seed_env_variables) && input.seed_env_variables.length > 0) {
            await createEnvironment(project.id, { name: 'seeded-env', variables: input.seed_env_variables }, dataDir);
          }
          const store = loadStore();
          const bundle = buildWorkspaceExport(store, { projectId: project.id });
          const jsonText = serializeWorkspaceExport(bundle);
          let outRel = null;
          if (resolvedOutPath && input.out_path !== '.') {
            const outFile = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
            fs.mkdirSync(path.dirname(outFile), { recursive: true });
            fs.writeFileSync(outFile, jsonText, 'utf8');
            outRel = path.relative(dataDir, outFile);
          }
          return { ok: true, action, data: { workspace: JSON.parse(jsonText), ...(outRel ? { out_path: outRel } : {}) } };
        }

        if (action === 'export_contract') {
          const store = loadStore();
          const doc = buildContractMarkdown(store, { projectId: project.id });
          const md = typeof doc === 'string' ? doc : (doc.markdown || '');
          let outRel = null;
          if (resolvedOutPath && input.out_path !== '.') {
            const outFile = sandbox.resolve(input.out_path, { mustExist: false, allowRoot: false });
            fs.mkdirSync(path.dirname(outFile), { recursive: true });
            fs.writeFileSync(outFile, md, 'utf8');
            outRel = path.relative(dataDir, outFile);
          }
          return { ok: true, action, data: { markdown: md, ...(outRel ? { out_path: outRel } : {}) } };
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
