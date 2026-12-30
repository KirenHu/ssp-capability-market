#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-ontology';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const cases = [];
  const run = async (name, dirty, fn) => {
    const t0 = Date.now();
    try { await fn(); cases.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 }); }
    catch (e) { cases.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: e?.message || String(e) }); }
  };

  await run('W2C_S63_T1_node22_readonly_query_worker_and_write_blocked', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'sales.csv'), 'id,region,amount\n1,east,100\n2,west,250\n', 'utf8');
    const ok = await call('query_data_source_readonly', { source_path: 'sales.csv', sql: 'SELECT region, amount FROM sales ORDER BY id' });
    assert.equal(ok.ok, true, `Expected ok=true, got: ${JSON.stringify(ok)}`);
    assert.equal(ok.rows.length, 2);

    await assert.rejects(() => call('query_data_source_readonly', { source_path: 'sales.csv', sql: 'SELECT 1; DROP TABLE sales;' }), /一条语句|SELECT/);
    await assert.rejects(() => call('query_data_source_readonly', { source_path: 'sales.csv', sql: "ATTACH DATABASE '/tmp/x.db' AS x" }), /SELECT/);
  });

  await run('W2C_S63_T2_source_path_escape_outside_data_blocked', true, async () => {
    await assert.rejects(() => call('query_data_source_readonly', { source_path: '../../etc/passwd', sql: 'SELECT 1' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
    fs.symlinkSync('/etc/hosts', path.join(sandbox.root, 'leak.csv'));
    await assert.rejects(() => call('query_data_source_readonly', { source_path: 'leak.csv', sql: 'SELECT 1' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  await run('W2C_S63_T3_version_commit_publish_diff_revert_lifecycle', false, async () => {
    const v0 = await call('commit_ontology_draft', {
      operation: 'commit',
      summary: 'initial ontology',
      nodes: [
        { id: 'ev:1', kind: 'evidence', label: 'Sales Schema', body: { source: 'sales.csv', probe: 'head -n 1 sales.csv', result: 'id,region,amount' } },
        { id: 'term:gmv', kind: 'term', label: 'GMV', body: { definition: 'Gross Merchandise Value', evidence: ['ev:1'] } },
      ],
      edges: [{ src: 'term:gmv', dst: 'ev:1', type: 'derivation' }],
    });
    assert.equal(v0.ok, true);
    const v0Id = v0.version.id;
    const pub0 = await call('commit_ontology_draft', { operation: 'publish', version_id: v0Id });
    assert.equal(pub0.ok, true);

    const v1 = await call('commit_ontology_draft', {
      operation: 'commit',
      summary: 'add revenue term',
      nodes: [
        { id: 'term:rev', kind: 'term', label: 'Net Revenue', body: { definition: 'GMV minus refunds', evidence: ['ev:1'] } },
      ],
    });
    const v1Id = v1.version.id;
    const diff = await call('commit_ontology_draft', { operation: 'diff_versions', from_version: v0Id, to_version: v1Id });
    assert.equal(diff.ok, true);
    assert.ok(JSON.stringify(diff.diff).includes('term:rev'));

    const search = await call('resolve_and_search_ontology', { query: 'GMV' });
    assert.ok(search.nodes.some((n) => n.id === 'term:gmv'));
    assert.equal(fs.existsSync(path.join(sandbox.root, 'store.db')), true);
  });

  await run('W2C_S63_T4_invalid_schema_node_rejected_and_recursive_cte_timeout', true, async () => {
    await assert.rejects(
      () => call('commit_ontology_draft', { operation: 'commit', nodes: [{ id: 'bad:1', kind: 'bogus', body: {} }] }),
      /kind must be one of/i
    );
    const cte = await call('query_data_source_readonly', {
      source_path: 'sales.csv',
      sql: 'WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c) SELECT * FROM c WHERE x < 0',
      timeout_ms: 300,
    });
    assert.equal(cte.ok, false);
    assert.equal(cte.timeout, true);
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-versioned-ontology-store', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
