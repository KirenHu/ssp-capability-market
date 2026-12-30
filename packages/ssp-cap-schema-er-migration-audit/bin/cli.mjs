#!/usr/bin/env node
/**
 * Standard SSP CLI Entrypoint for ssp-cap-schema-er-migration-audit
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, ENGINE_BIN, ENGINE_WASM, loadManifest, PKG_ROOT } from '../src/service.mjs';

const require = createRequire(import.meta.url);

function printHelp(manifest, tools) {
  const lines = [
    `${manifest.service_id} v${manifest.version} — ${manifest.service_name}`,
    '',
    'Usage:',
    '  node bin/cli.mjs --self-check --data <tenant_dir>',
    '  node bin/cli.mjs --list-tools',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input \'<json>\'',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input-file <rel_json_path>',
    '',
    'Available Tools:',
    ...tools.map((t) => `  - ${t.name}: ${t.description}`),
    '',
    'Tenant Isolation:',
    '  All schema/migration files and runtime state (HOME/YUNFAN_HOME/SCHEMADOCK_HOME) are strictly confined to --data <tenant_dir> (or SSP_DATA_DIR).',
  ];
  console.log(lines.join('\n'));
}

function runSelfCheck(manifest, dataDir) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < 22) {
    throw new Error(`Node.js >= 22 required, found ${process.version}`);
  }
  const sandbox = createTenantSandbox(dataDir);
  const probeFile = sandbox.resolve(`.ssp_self_check_${process.pid}.tmp`, { mustExist: false, allowRoot: false });
  fs.writeFileSync(probeFile, 'ok\n', 'utf8');
  const readBack = fs.readFileSync(probeFile, 'utf8').trim();
  fs.unlinkSync(probeFile);
  if (readBack !== 'ok') {
    throw new Error('Tenant sandbox read/write probe failed.');
  }

  if (!fs.existsSync(ENGINE_BIN) || !fs.existsSync(ENGINE_WASM)) {
    throw new Error('Missing co-located src/core/bin/schemadock.cjs or src/core/bin/libpg-query.wasm.');
  }

  // Verify built-in node:sqlite works for in-memory dryrun
  const sqlite = require('node:sqlite');
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('CREATE TABLE _probe(id INTEGER); INSERT INTO _probe VALUES (1);');
  const row = db.prepare('SELECT id FROM _probe').get();
  db.close();
  if (!row || row.id !== 1) {
    throw new Error('node:sqlite in-memory probe failed.');
  }

  const licManifestPath = path.join(PKG_ROOT, manifest.licensing.recursive_deps_manifest_path);
  const deps = JSON.parse(fs.readFileSync(licManifestPath, 'utf8'));
  for (const d of deps) {
    const abs = path.join(PKG_ROOT, d.license_rel_path);
    if (!fs.existsSync(abs) || d.status !== 'GREEN_PERMISSIVE') {
      throw new Error(`License compliance self-check failed for ${d.pkg}`);
    }
  }

  return {
    ok: true,
    service_id: manifest.service_id,
    version: manifest.version,
    arch: os.arch(),
    platform: process.platform,
    node_version: process.version,
    data_dir: sandbox.root,
    checks: [
      { name: 'node_version', passed: true, value: process.version },
      { name: 'tenant_sandbox_rw', passed: true },
      { name: 'colocated_wasm_present', passed: true, wasm_bytes: fs.statSync(ENGINE_WASM).size },
      { name: 'node_sqlite_in_memory', passed: true },
      { name: 'license_manifest_integrity', passed: true, audited_components: deps.length },
    ],
  };
}

async function main() {
  const manifest = loadManifest();
  const tools = createServiceTools();
  const opts = parseCommonCliArgs(process.argv.slice(2));

  if (opts.help || (!opts.selfCheck && !opts.listTools && !opts.tool)) {
    printHelp(manifest, tools);
    process.exit(0);
  }

  if (opts.listTools) {
    console.log(
      JSON.stringify(
        tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        null,
        2
      )
    );
    process.exit(0);
  }

  if (opts.selfCheck) {
    const result = runSelfCheck(manifest, opts.dataDir);
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }

  const sandbox = createTenantSandbox(opts.dataDir);
  const tool = tools.find((t) => t.name === opts.tool);
  if (!tool) {
    throw new Error(`Unknown tool: ${opts.tool}`);
  }

  let inputObj = {};
  if (opts.inputFile) {
    const resolvedInput = sandbox.resolve(opts.inputFile, { mustExist: true, allowRoot: false });
    inputObj = JSON.parse(fs.readFileSync(resolvedInput, 'utf8'));
  } else if (opts.input) {
    inputObj = JSON.parse(opts.input);
  }

  const result = await tool.handler(inputObj, { dataDir: sandbox.root, sandbox });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  const code = err instanceof SandboxError ? err.code : (err?.code || 'E_CLI_ERROR');
  const message = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ ok: false, error: { code, message } }));
  process.exit(1);
});
