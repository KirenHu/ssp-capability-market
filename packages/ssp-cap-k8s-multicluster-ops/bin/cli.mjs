#!/usr/bin/env node
/**
 * Standard SSP CLI Entrypoint
 * Supports: --help, --self-check, --list-tools / list-tools, --manifest,
 * --tool <name> / call <name> with --data <dir> and --input <json|@file> / --input-file <path>.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools, loadManifest, PKG_ROOT } from '../src/service.mjs';

function printHelp(manifest, tools) {
  const lines = [
    `${manifest.service_id} v${manifest.version} — ${manifest.service_name}`,
    '',
    'Usage:',
    '  node bin/cli.mjs --self-check --data <tenant_dir>',
    '  node bin/cli.mjs --list-tools',
    '  node bin/cli.mjs --manifest',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input \'<json>\'',
    '  node bin/cli.mjs --tool <tool_name> --data <tenant_dir> --input-file <rel_json_path>',
    '  node bin/cli.mjs call <tool_name> --data <tenant_dir> --input \'<json>|@<rel_path>\'',
    '',
    'Available Tools:',
    ...tools.map((t) => `  - ${t.name}: ${t.description}`),
    '',
    'Tenant Isolation:',
    '  All file paths are strictly confined to --data <tenant_dir> (or SSP_DATA_DIR).',
  ];
  console.log(lines.join('\n'));
}

function resolvePythonBin(explicitPy) {
  if (explicitPy) return explicitPy;
  if (process.env.SSP_PYTHON) return process.env.SSP_PYTHON;
  if (fs.existsSync('/tmp/venv/bin/python')) return '/tmp/venv/bin/python';
  return 'python3';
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
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0 || d.status !== 'GREEN_PERMISSIVE') {
      throw new Error(`License compliance self-check failed for ${d.pkg}`);
    }
  }

  const checks = [
    { name: 'node_version', passed: true, value: process.version },
    { name: 'tenant_sandbox_rw', passed: true },
    { name: 'license_manifest_integrity', passed: true, audited_components: deps.length },
  ];

  if (manifest.runtime?.stack === 'node_and_python') {
    const pyBin = resolvePythonBin(pythonOpt);
    const pyVer = execFileSync(pyBin, ['--version'], { encoding: 'utf8' }).trim();
    checks.push({ name: 'python_runtime', passed: true, python_bin: pyBin, value: pyVer });
  }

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

function validateAllPathLikeArgs(obj, sandbox, skipKeys = []) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) validateAllPathLikeArgs(item, sandbox, skipKeys);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (skipKeys.includes(k)) continue;
    if (/(?:^|_)(?:path|dir|file|folder)s?(?:$|_)/i.test(k)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        sandbox.resolve(v, { mustExist: false, allowRoot: true });
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === 'string' && item.trim().length > 0) {
            sandbox.resolve(item, { mustExist: false, allowRoot: true });
          } else if (item && typeof item === 'object') {
            validateAllPathLikeArgs(item, sandbox, skipKeys);
          }
        }
      }
    } else if (v && typeof v === 'object') {
      validateAllPathLikeArgs(v, sandbox, skipKeys);
    }
  }
}

async function main() {
  const manifest = loadManifest();
  const tools = createServiceTools();
  const rawArgv = process.argv.slice(2);
  const opts = parseCommonCliArgs(rawArgv);

  if (rawArgv.includes('--manifest')) {
    console.log(JSON.stringify(manifest, null, 2));
    process.exit(0);
  }

  // Support alias positional forms: `list-tools` and `call <tool_name>`
  if (opts.positional[0] === 'list-tools') {
    opts.listTools = true;
  } else if (opts.positional[0] === 'call' && opts.positional[1] && !opts.tool) {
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

  validateAllPathLikeArgs(inputObj, sandbox, tool.skipPathKeys || []);

  const pythonBin = manifest.runtime?.stack === 'node_and_python' ? resolvePythonBin(opts.python) : null;
  const result = await tool.handler(inputObj, { dataDir: sandbox.root, sandbox, pythonBin });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  const code = err instanceof SandboxError ? err.code : (err?.code || 'E_CLI_ERROR');
  const message = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ ok: false, error: { code, message } }));
  process.exit(1);
});
