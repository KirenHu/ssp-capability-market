#!/usr/bin/env node
/**
 * Standard SSP CLI Entrypoint for ssp-cap-docx-structured-editor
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
    '  node bin/cli.mjs --self-check --data <tenant_dir> [--python <python_bin>]',
    '  node bin/cli.mjs --list-tools',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input \'<json>\'',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input-file <rel_json_path>',
    '',
    'Available Tools:',
    ...tools.map((t) => `  - ${t.name}: ${t.description}`),
    '',
    'Tenant Isolation:',
    '  All .docx and image paths are strictly confined to --data <tenant_dir> (or SSP_DATA_DIR).',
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

  // Verify Python runtime + offline python-docx / lxml / typing_extensions + docx_lab_plugin imports
  const pyBin = resolvePythonBin(pythonOpt);
  const pyCheck = spawnSync(
    pyBin,
    [
      '-c',
      'import json, sys, docx, lxml.etree, typing_extensions, docx_lab_plugin; print(json.dumps({"python": sys.version.split()[0], "docx": docx.__version__, "lxml": lxml.etree.__version__, "plugin": docx_lab_plugin.__version__}))',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONPATH: path.join(PKG_ROOT, 'src', 'core'),
        HOME: sandbox.root,
      },
      timeout: 30000,
    }
  );
  if (pyCheck.status !== 0) {
    throw new Error(`Python runtime self-check failed (${pyBin}): ${(pyCheck.stderr || pyCheck.stdout || '').trim()}`);
  }
  const pyInfo = JSON.parse(pyCheck.stdout.trim());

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
    python_version: pyInfo.python,
    data_dir: sandbox.root,
    checks: [
      { name: 'node_version', passed: true, value: process.version },
      { name: 'python_runtime_and_wheels', passed: true, value: pyInfo },
      { name: 'tenant_sandbox_rw', passed: true },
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
    inputObj = JSON.parse(opts.input);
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
