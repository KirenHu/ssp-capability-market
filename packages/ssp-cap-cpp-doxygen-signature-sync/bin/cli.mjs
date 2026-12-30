#!/usr/bin/env node
/**
 * Standard SSP CLI Entrypoint for ssp-cap-cpp-doxygen-signature-sync
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, loadManifest, PKG_ROOT, resolvePythonBin } from '../src/service.mjs';

function printHelp(manifest, tools) {
  const lines = [
    `${manifest.service_id} v${manifest.version} — ${manifest.service_name}`,
    '',
    'Usage:',
    '  node bin/cli.mjs --self-check --data <tenant_dir>',
    '  node bin/cli.mjs --manifest',
    '  node bin/cli.mjs --list-tools | list-tools',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input \'<json|@rel_file>\'',
    '  node bin/cli.mjs call <tool_name> --data <tenant_dir> --input \'<json|@rel_file>\'',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input-file <rel_json_path>',
    '',
    'Available Tools:',
    ...tools.map((t) => `  - ${t.name}: ${t.description}`),
    '',
    'Tenant Isolation:',
    '  All file paths are strictly confined to --data <tenant_dir> (or SSP_DATA_DIR).',
  ];
  console.log(lines.join('\n'));
}

function runSelfCheck(manifest, dataDir, pythonOpt) {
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

  const licManifestPath = path.join(PKG_ROOT, manifest.licensing.recursive_deps_manifest_path);
  const deps = JSON.parse(fs.readFileSync(licManifestPath, 'utf8'));
  for (const d of deps) {
    const abs = path.join(PKG_ROOT, d.license_rel_path);
    if (!fs.existsSync(abs) || d.status !== 'GREEN_PERMISSIVE') {
      throw new Error(`License compliance self-check failed for ${d.pkg}`);
    }
  }

  const checks = [
    { name: 'node_version', passed: true, value: process.version },
    { name: 'tenant_sandbox_rw', passed: true },
    { name: 'license_manifest_integrity', passed: true, audited_components: deps.length },
  ];

  const pyBin = resolvePythonBin(pythonOpt);
  const pyImports = ["tree_sitter","tree_sitter_cpp"];
  const pyScript = [
    'import json, sys',
    'missing = []',
    'for mod in ' + JSON.stringify(pyImports) + ':',
    '    try: __import__(mod)',
    '    except Exception as e: missing.append(f"{mod}: {e}")',
    'print(json.dumps({"python": sys.version.split()[0], "missing": missing}))',
    'sys.exit(1 if missing else 0)',
  ].join('\n');
  const pyRes = spawnSync(pyBin, ['-c', pyScript], { encoding: 'utf8', timeout: 15000 });
  if (pyRes.status !== 0) {
    throw new Error(`Python runtime self-check failed (${pyBin}): ${(pyRes.stderr || pyRes.stdout || '').trim()}`);
  }
  const pyInfo = JSON.parse((pyRes.stdout || '{}').trim());
  checks.push({ name: 'python_runtime', passed: true, value: pyInfo.python, imports: pyImports });

  return {
    ok: true,
    service_id: manifest.service_id,
    version: manifest.version,
    arch: os.arch(),
    platform: process.platform,
    node_version: process.version,
    data_dir: sandbox.root,
    checks,
  };
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const showManifest = rawArgv.includes('--manifest');
  const filteredArgv = rawArgv.filter((a) => a !== '--manifest');
  const manifest = loadManifest();
  const tools = createServiceTools();

  if (showManifest) {
    console.log(JSON.stringify(manifest, null, 2));
    process.exit(0);
  }

  const opts = parseCommonCliArgs(filteredArgv);
  if (!opts.listTools && opts.positional[0] === 'list-tools') {
    opts.listTools = true;
  }
  if (!opts.tool && opts.positional[0] === 'call' && opts.positional[1]) {
    opts.tool = opts.positional[1];
  }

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
    const result = runSelfCheck(manifest, opts.dataDir, opts.python);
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
    if (opts.input.startsWith('@')) {
      const resolvedInput = sandbox.resolve(opts.input.slice(1), { mustExist: true, allowRoot: false });
      inputObj = JSON.parse(fs.readFileSync(resolvedInput, 'utf8'));
    } else {
      inputObj = JSON.parse(opts.input);
    }
  }

  const result = await tool.handler(inputObj, {
    dataDir: sandbox.root,
    sandbox,
    pythonBin: opts.python,
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  const code = err instanceof SandboxError ? err.code : (err?.code || 'E_CLI_ERROR');
  const message = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ ok: false, error: { code, message } }));
  process.exit(1);
});
