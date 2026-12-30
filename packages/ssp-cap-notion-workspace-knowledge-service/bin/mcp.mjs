#!/usr/bin/env node
import '../src/lib/quiet_sqlite.mjs';
/**
 * Standard SSP Stdio MCP Server Entrypoint for ssp-cap-notion-workspace-knowledge-service
 */
import { parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { startMcpServer } from '../src/lib/mcp_server.mjs';
import { createServiceTools, loadManifest } from '../src/service.mjs';

const manifest = loadManifest();
const opts = parseCommonCliArgs(process.argv.slice(2));
const tools = createServiceTools();

if (!opts.dataDir) {
  process.stderr.write('ERROR: --data <tenant_dir> or SSP_DATA_DIR is required for MCP server.\n');
  process.exit(2);
}

startMcpServer({
  serviceId: manifest.service_id,
  version: manifest.version,
  dataDir: opts.dataDir,
  tools,
  pythonBin: opts.python || process.env.SSP_PYTHON || null,
});
