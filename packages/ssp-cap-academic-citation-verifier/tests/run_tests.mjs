#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-cite');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

function startMockRegistries() {
  const state = { crossrefHits: 0, force429: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname.startsWith('/works/')) {
      state.crossrefHits += 1;
      if (state.force429) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        return res.end(JSON.stringify({ message: 'rate limited' }));
      }
      const doi = decodeURIComponent(u.pathname.slice('/works/'.length));
      if (doi === '10.1000/real-paper') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          status: 'ok',
          message: {
            DOI: '10.1000/real-paper',
            title: ['Attention Is All You Need'],
            author: [{ family: 'Vaswani', given: 'Ashish' }],
            issued: { 'date-parts': [[2017]] },
            'container-title': ['NeurIPS'],
            pages: '5998-6008',
          },
        }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('Resource not found.');
    }
    if (u.pathname.endsWith('/esummary.fcgi')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        result: {
          '12345678': {
            title: 'Clinical Trial Analysis.',
            authors: [{ name: 'Smith J' }],
            pubdate: '2023 Jan',
            fulljournalname: 'Lancet',
            articleids: [{ idtype: 'doi', value: '10.1000/real-paper' }],
          },
        },
      }));
    }
    if (u.pathname === '/api/query') {
      res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
      return res.end('<?xml version="1.0"?><feed><entry><title>Neural Scaling</title><published>2024-01-10T00:00:00Z</published><author><name>Alice Chen</name></author></entry></feed>');
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, overrides: { crossref: base, pubmed: base, arxiv: base }, state });
    });
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockRegistries();
try {
  await runCase('e2e_loopback_verify_doi_pmid_arxiv_and_gbt7714', false, async () => {
    const verified = await tools.academic_citation_verify.handler(
      {
        action: 'verify_citation',
        bibtex: '@article{v2017, title={Attention Is All You Need}, author={Vaswani, Ashish}, year={2017}, doi={10.1000/real-paper}}',
        provider_overrides: mock.overrides,
      },
      { dataDir, sandbox }
    );
    assert.equal(verified.ok, true);
    assert.equal(verified.data.status, 'ok');
    assert.ok(verified.data.evidenceId, 'REP evidence must be persisted inside --data/cite-cache');

    const arx = await tools.academic_citation_verify.handler(
      { action: 'verify_citation', citation: 'arxiv:2401.00001', provider_overrides: mock.overrides },
      { dataDir, sandbox }
    );
    assert.equal(arx.data.resolved.title, 'Neural Scaling');

    const gbt = await tools.academic_citation_verify.handler(
      {
        action: 'export_gbt7714',
        bibtex: '@article{v2017, title={Attention Is All You Need}, author={Vaswani, Ashish}, journal={NeurIPS}, year={2017}, pages={5998-6008}}',
      },
      { dataDir, sandbox }
    );
    assert.ok((gbt.data.formatted?.entry || '').includes('Attention Is All You Need'));
  });

  await runCase('W2D10_T1_hallucinated_doi_and_title_mismatch', true, async () => {
    const fake = await tools.academic_citation_verify.handler(
      { action: 'verify_citation', citation: 'doi:10.9999/nonexistent-hallucination', provider_overrides: mock.overrides },
      { dataDir, sandbox }
    );
    assert.equal(fake.data.notFound, true);
    assert.notEqual(fake.data.status, 'ok');

    const mismatch = await tools.academic_citation_verify.handler(
      {
        action: 'verify_citation',
        bibtex: '@article{bad, title={Completely Fabricated Title About Dragons}, author={Vaswani, Ashish}, year={2017}, doi={10.1000/real-paper}}',
        provider_overrides: mock.overrides,
      },
      { dataDir, sandbox }
    );
    assert.equal(mismatch.data.status, 'fail');
    assert.ok(mismatch.data.checks.some((c) => c.status === 'fail' && /title/i.test(c.detail || c.check)));
  });

  await runCase('W2D10_T2_malformed_bibtex_and_unicode_braces', true, async () => {
    const bad = await tools.academic_citation_verify.handler(
      { action: 'parse_bibtex', bibtex: '@article{k1, title={{Deep {Learning' },
      { dataDir, sandbox }
    );
    assert.equal(bad.data.balanced, false);
    assert.ok(bad.data.diagnostics.length > 0);

    const cjk = await tools.academic_citation_verify.handler(
      { action: 'parse_bibtex', bibtex: '@article{zh1, title={{深度学习}综述}, author={张三 and 李四}, year={2025}}' },
      { dataDir, sandbox }
    );
    assert.equal(cjk.data.balanced, true);
    assert.equal(cjk.data.count, 1);
    assert.ok(cjk.data.entries[0].fields.title.includes('深度学习'));
  });

  await runCase('W2D10_T3_bibtex_path_traversal_and_429_cache', true, async () => {
    await assert.rejects(
      () => tools.academic_citation_verify.handler({ action: 'parse_bibtex', bibtex_path: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );

    const doi429 = '10.1000/rate-limit-test';
    mock.state.force429 = true;
    const hitsBefore = mock.state.crossrefHits;
    const r1 = await tools.academic_citation_verify.handler(
      { action: 'verify_citation', citation: `doi:${doi429}`, provider_overrides: mock.overrides },
      { dataDir, sandbox }
    );
    assert.equal(r1.data.lookupError, true);
    assert.ok(r1.data.checks.some((c) => c.code === 'rate_limited'));

    mock.state.force429 = false;
    const r2 = await tools.academic_citation_verify.handler(
      { action: 'verify_citation', citation: `doi:${doi429}`, provider_overrides: mock.overrides },
      { dataDir, sandbox }
    );
    assert.ok(mock.state.crossrefHits >= hitsBefore + 2, '429 response must NOT be cached');
    assert.equal(r2.data.notFound, true);
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-academic-citation-verifier', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
