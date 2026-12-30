/**
 * SSP Service Adapter for ssp-cap-influxdb2-timeseries-gateway
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyze,
  fluxString,
  loadConfig,
  parseFluxCsv,
  resolveConnection,
  runQuery,
  setRuntimeConfig,
  TOOLS,
  writeLines,
} from './core/mcp-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function loadSandboxedConfig(input, dataDir, sandbox) {
  let cfgAbs = null;
  if (typeof input.config_path === 'string' && input.config_path.trim() !== '') {
    const resolved = sandbox.resolve(input.config_path, { mustExist: true, allowRoot: true });
    if (fs.statSync(resolved).isDirectory()) {
      const def = path.join(resolved, 'influx-config.json');
      if (fs.existsSync(def)) {
        sandbox.assertNoSymlinkEscape(def);
        cfgAbs = def;
      } else {
        return { emptyDir: true, directory: sandbox.toRelative(resolved), cfg: { connections: [], allowWrite: false, timeoutMs: 30000, maxRows: 200 } };
      }
    } else {
      sandbox.assertNoSymlinkEscape(resolved);
      cfgAbs = resolved;
    }
  } else {
    const def = path.join(dataDir, 'influx-config.json');
    if (fs.existsSync(def)) {
      sandbox.assertNoSymlinkEscape(def);
      cfgAbs = def;
    }
  }
  const cfg = cfgAbs ? loadConfig(cfgAbs) : { connections: [], allowWrite: false, timeoutMs: 30000, maxRows: 200 };
  setRuntimeConfig(cfg);
  return { emptyDir: false, cfgAbs, cfg };
}

function redactTokenInError(err, cfg) {
  let msg = err instanceof Error ? err.message : String(err);
  for (const c of cfg.connections || []) {
    const tok = c.token || (c.tokenEnv ? process.env[c.tokenEnv] : '');
    if (tok && tok.length > 0) msg = msg.split(tok).join('[redacted]');
  }
  const out = new Error(msg);
  out.code = err?.code || 'E_INFLUXDB';
  return out;
}

function scanStrings(obj, sandbox, flags = []) {
  if (typeof obj === 'string') {
    const r = sandbox.sanitizeUntrustedText(obj, { field: 'influx_payload' });
    if (r.flagged) flags.push(...r.flags);
    return flags;
  }
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 100)) scanStrings(item, sandbox, flags);
  } else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) scanStrings(v, sandbox, flags);
  }
  return flags;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  const schemaTool = TOOLS.find((t) => t.name === 'influx_schema');

  return [
    mkTool('influxdb2_query_and_schema', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const loaded = loadSandboxedConfig(input, dataDir, sandbox);
      const action = String(input.action || 'status').trim();

      if (action === 'status' || (loaded.emptyDir && !input.action)) {
        return {
          ok: true,
          mode: 'local_status',
          allow_write: loaded.cfg.allowWrite === true,
          connections: loaded.cfg.connections.map((c) => ({ id: c.id, label: c.label, url: c.url, org: c.org, bucket: c.bucket, default: c.default })),
          prompt_injection_flags: [],
        };
      }

      try {
        const conn = resolveConnection(input.connection);
        let result;
        if (action === 'query') {
          result = await runQuery(conn, { query: input.flux, org: input.org, maxRows: input.max_rows });
        } else if (action === 'analyze') {
          result = await analyze(conn, { query: input.flux, org: input.org });
        } else if (['buckets', 'measurements', 'fields', 'tags', 'tagValues'].includes(action)) {
          if (!schemaTool) throw new Error('influx_schema helper missing');
          result = await schemaTool.handler({
            connection: input.connection,
            action,
            bucket: input.bucket,
            measurement: input.measurement,
            tag: input.tag,
            org: input.org,
          });
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }
        const flags = scanStrings(result, sandbox);
        return { ok: true, action, result, prompt_injection_flags: flags };
      } catch (err) {
        throw redactTokenInError(err, loaded.cfg);
      }
    }),

    mkTool('influxdb2_write_line_protocol', async (args, { dataDir, sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const loaded = loadSandboxedConfig(input, dataDir, sandbox);
      if (!loaded.cfg.allowWrite) {
        const err = new Error('InfluxDB write refused: allowWrite is false in tenant configuration.');
        err.code = 'E_WRITE_DISABLED';
        throw err;
      }
      if (input.approved !== true) {
        const err = new Error('InfluxDB write refused: explicit approved=true is required.');
        err.code = 'E_APPROVAL_REQUIRED';
        throw err;
      }

      try {
        const conn = resolveConnection(input.connection);
        const result = await writeLines(conn, {
          bucket: input.bucket,
          org: input.org,
          lines: input.lines,
          precision: input.precision,
        });
        return { ok: true, result, prompt_injection_flags: [] };
      } catch (err) {
        throw redactTokenInError(err, loaded.cfg);
      }
    }),
  ];
}

export { fluxString, parseFluxCsv };
