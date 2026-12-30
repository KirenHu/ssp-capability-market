#!/usr/bin/env node
/**
 * Standard SSP Stdio MCP Server Entrypoint
 */
import fs from 'node:fs';
import { parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { startMcpServer } from '../src/lib/mcp_server.mjs';
import { createServiceTools, loadManifest } from '../src/service.mjs';

const manifest = loadManifest();
const opts = parseCommonCliArgs(process.argv.slice(2));
const rawTools = createServiceTools();

if (!opts.dataDir) {
  process.stderr.write('ERROR: --data <tenant_dir> or SSP_DATA_DIR is required for MCP server.\n');
  process.exit(2);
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

const tools = rawTools.map((t) => ({
  ...t,
  handler: async (args, ctx) => {
    validateAllPathLikeArgs(args, ctx.sandbox, t.skipPathKeys || []);
    return t.handler(args, ctx);
  },
}));

const pythonBin = opts.python || process.env.SSP_PYTHON || (fs.existsSync('/tmp/venv/bin/python') ? '/tmp/venv/bin/python' : 'python3');

startMcpServer({
  serviceId: manifest.service_id,
  version: manifest.version,
  dataDir: opts.dataDir,
  tools,
  pythonBin: manifest.runtime?.stack === 'node_and_python' ? pythonBin : null,
});
