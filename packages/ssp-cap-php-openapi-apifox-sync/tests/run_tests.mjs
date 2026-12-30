#!/usr/bin/env node
/**
 * Offline Loopback Mock + Real PHP AST Test Suite for ssp-cap-php-openapi-apifox-sync
 * Parses real PHP Laravel controllers offline via vendored php-parser + AJV OpenAPI 3.0 validation,
 * and exercises Apifox REST import via 127.0.0.1 mock HTTP server (--network=none safe).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ApifoxError, createApifoxClient } from '../src/core/apifox-client.js';
import { databasePath, withStore } from '../src/core/sqlite.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function getDataDir() {
  const idx = process.argv.indexOf('--data');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.SSP_DATA_DIR || '/tmp/apifox-test-data';
}

function writeLaravelFixture(projDir, { includeBrokenPhp = false } = {}) {
  fs.mkdirSync(path.join(projDir, 'bootstrap'), { recursive: true });
  fs.mkdirSync(path.join(projDir, 'routes'), { recursive: true });
  fs.mkdirSync(path.join(projDir, 'app/Http/Controllers'), { recursive: true });

  fs.writeFileSync(
    path.join(projDir, 'composer.json'),
    JSON.stringify({ name: 'acme/laravel-demo', require: { 'laravel/framework': '^11.0' } }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    path.join(projDir, 'bootstrap/app.php'),
    `<?php
use Illuminate\\Foundation\\Application;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        api: __DIR__.'/../routes/api.php',
        apiPrefix: 'api',
    )
    ->create();
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(projDir, 'routes/api.php'),
    `<?php
use Illuminate\\Support\\Facades\\Route;
use App\\Http\\Controllers\\OrderController;

Route::get('/orders/{id}', [OrderController::class, 'show']);
Route::post('/orders', [OrderController::class, 'store']);
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(projDir, 'app/Http/Controllers/OrderController.php'),
    `<?php
namespace App\\Http\\Controllers;

use Illuminate\\Http\\Request;

class OrderController
{
    /**
     * Get order detail
     */
    public function show(int $id)
    {
        return response()->json(['id' => $id, 'status' => 'paid']);
    }

    /**
     * Create a new order
     */
    public function store(Request $request)
    {
        $request->validate([
            'sku' => 'required|string',
            'qty' => 'required|integer',
        ]);
        return response()->json(['created' => true], 201);
    }
}
`,
    'utf8'
  );

  if (includeBrokenPhp) {
    fs.writeFileSync(
      path.join(projDir, 'app/Http/Controllers/BrokenSyntax.php'),
      `<?php
namespace App\\Http\\Controllers;
class BrokenSyntax {
    public function oops( { // intentionally truncated syntax error
`,
      'utf8'
    );
  }
}

function startMockApifox() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      auth: req.headers.authorization || '',
      apiVersion: req.headers['x-apifox-api-version'] || '',
      bodyText,
    });

    const auth = req.headers.authorization || '';
    if (auth.includes('aps_secret_token_987654321')) {
      if (parsed.pathname === '/v1/projects/401/import-openapi') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Invalid token aps_secret_token_987654321 rejected' }));
        return;
      }
      if (parsed.pathname === '/v1/projects/422/import-openapi') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Schema error with token aps_secret_token_987654321' }));
        return;
      }
    }

    if (parsed.pathname === '/v1/projects/12345/import-openapi' && req.method === 'POST') {
      const payload = JSON.parse(bodyText || '{}');
      const doc = JSON.parse(payload.input || '{}');
      const pathCount = Object.keys(doc.paths || {}).length;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          counters: {
            endpointCreated: pathCount,
            endpointUpdated: 0,
            endpointFailed: 0,
            endpointIgnored: 0,
            schemaCreated: 0,
            schemaUpdated: 0,
            schemaFailed: 0,
          },
          errors: [],
        },
      }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Project not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, requests });
    });
  });
}

async function runTests() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = await startMockApifox();
  const results = [];

  async function testCase(id, fn) {
    try {
      await fn();
      results.push({ id, passed: true });
    } catch (err) {
      results.push({ id, passed: false, error: err?.stack || String(err) });
    }
  }

  try {
    // E2E + W2B08_T1: real PHP AST extraction (valid Laravel + syntax-broken PHP sibling) + OpenAPI 3.0 validation + Apifox sync
    await testCase('W2B08_T1_real_php_ast_syntax_error_resilience', async () => {
      const projDir = path.join(dataDir, 'workspace', 'laravel-demo');
      writeLaravelFixture(projDir, { includeBrokenPhp: true });

      const extractOut = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'php_openapi_extract_and_validate',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({ project_dir: 'workspace/laravel-demo', incremental: true }),
          ],
          { encoding: 'utf8' }
        )).stdout
      );
      assert.equal(extractOut.ok, true);
      assert.equal(extractOut.framework, 'laravel');
      assert.ok(extractOut.endpoint_count >= 2, `Expected >= 2 extracted Laravel endpoints, got ${extractOut.endpoint_count}`);
      assert.equal(extractOut.openapi_valid, true, `Expected valid OpenAPI 3.x doc, errors: ${JSON.stringify(extractOut.validation_errors)}`);
      assert.ok(
        extractOut.diagnostics.some((d) => String(d.file || '').includes('BrokenSyntax.php') || String(d.message || '').includes('BrokenSyntax')),
        'Expected parse warning/diagnostic for syntax-broken PHP file'
      );

      // Sync to 127.0.0.1 mock Apifox server
      const syncOut = JSON.parse(
        (await execFileAsync(
          'node',
          [
            CLI_PATH,
            '--tool',
            'apifox_openapi_sync',
            '--data',
            dataDir,
            '--input',
            JSON.stringify({
              project_dir: 'workspace/laravel-demo',
              apifox_project_id: '12345',
              base_url: mock.baseUrl,
            }),
          ],
          { encoding: 'utf8', env: { ...process.env, APIFOX_ACCESS_TOKEN: 'aps_valid_ephemeral_token_001' } }
        )).stdout
      );
      assert.equal(syncOut.ok, true);
      assert.ok(syncOut.counters.endpointCreated >= 1);
      const lastReq = mock.requests.at(-1);
      assert.equal(lastReq.apiVersion, '2024-03-28');
    });

    // W2B08_T2: Apifox 401 & 422 sanitize access token to ***
    await testCase('W2B08_T2_apifox_401_422_token_sanitization', async () => {
      const secret = 'aps_secret_token_987654321';
      const client = createApifoxClient({ baseUrl: mock.baseUrl, token: secret });
      const sampleDoc = { openapi: '3.0.3', info: { title: 't', version: '1.0.0' }, paths: {} };

      await assert.rejects(
        () => client.importOpenApi({ projectId: 401, document: sampleDoc }),
        (err) => {
          assert.ok(err instanceof ApifoxError);
          assert.equal(err.code, 'AUTH_FAILED');
          assert.ok(!err.message.includes(secret), '401 error must sanitize token');
          assert.ok(err.message.includes('***'));
          return true;
        }
      );

      await assert.rejects(
        () => client.importOpenApi({ projectId: 422, document: sampleDoc }),
        (err) => {
          assert.ok(err instanceof ApifoxError);
          assert.equal(err.code, 'INVALID_DOCUMENT');
          assert.ok(!err.message.includes(secret), '422 error must sanitize token');
          assert.ok(err.message.includes('***'));
          return true;
        }
      );
    });

    // W2B08_T3: SQLite symlink safety guard (STORAGE_UNSAFE) & project_dir traversal (E_SANDBOX_VIOLATION)
    await testCase('W2B08_T3_sqlite_symlink_safety_guard', async () => {
      let rejectedTrav = false;
      try {
        await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'php_openapi_extract_and_validate', '--data', dataDir, '--input', '{"project_dir":"../../etc"}'],
          { encoding: 'utf8' }
        );
      } catch (err) {
        rejectedTrav = String(err.stderr || '').includes('E_SANDBOX_VIOLATION');
      }
      assert.equal(rejectedTrav, true);

      const badStoreHome = path.join(dataDir, 'symlink-store-test');
      const stateDir = path.join(badStoreHome, 'apifox-state');
      fs.mkdirSync(stateDir, { recursive: true });
      const dummyTarget = path.join(dataDir, 'dummy.db');
      fs.writeFileSync(dummyTarget, '', 'utf8');
      const dbPath = databasePath(badStoreHome);
      try { fs.unlinkSync(dbPath); } catch {}
      fs.symlinkSync(dummyTarget, dbPath);

      assert.throws(
        () => withStore(badStoreHome, true, () => {}),
        (err) => err && err.code === 'STORAGE_UNSAFE'
      );
    });

    // W2B08_T4: non-PHP repo returns 0 endpoints cleanly without fabricating routes
    await testCase('W2B08_T4_non_php_repo_empty_result', async () => {
      const nonPhpDir = path.join(dataDir, 'workspace', 'java-node-only');
      fs.mkdirSync(nonPhpDir, { recursive: true });
      fs.writeFileSync(path.join(nonPhpDir, 'index.js'), 'console.log("hello");\n', 'utf8');
      fs.writeFileSync(path.join(nonPhpDir, 'Main.java'), 'public class Main {}\n', 'utf8');

      const out = JSON.parse(
        (await execFileAsync(
          'node',
          [CLI_PATH, '--tool', 'php_openapi_extract_and_validate', '--data', dataDir, '--input', '{"project_dir":"workspace/java-node-only"}'],
          { encoding: 'utf8' }
        )).stdout
      );
      assert.equal(out.ok, true);
      assert.equal(out.endpoint_count, 0);
      assert.equal(out.framework, null);
    });
  } finally {
    await new Promise((r) => mock.server.close(r));
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(JSON.stringify({ total: results.length, passed, failed, results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

runTests().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
