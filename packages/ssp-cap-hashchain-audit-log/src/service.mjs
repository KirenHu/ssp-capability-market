/**
 * SSP Service Adapter for ssp-cap-hashchain-audit-log
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, exportEvents, toSiem, verifyLog } from './core/audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function streamOpts(dataDir, stream) {
  const safeStream = typeof stream === 'string' && stream.trim() ? stream.trim() : 'default';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(safeStream)) {
    const err = new Error(`Invalid audit stream name: ${safeStream}`);
    err.code = 'E_SANDBOX_VIOLATION';
    throw err;
  }
  const home = path.join(dataDir, 'audit-streams', safeStream);
  return { home, path: path.join(home, 'audit-log', 'audit.jsonl') };
}

function escapeCefHeader(v) {
  return String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function escapeCefExt(v) {
  return String(v ?? '').replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function escapeLeef(v) {
  return String(v ?? '').replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\|/g, '\\|');
}

function formatCef(records) {
  return records.map((r) => {
    const head = `CEF:0|SSP|hashchain-audit-log|1.0|${escapeCefHeader(r.type)}|${escapeCefHeader(r.outcome || 'recorded')}|3|`;
    const ext = [
      `rt=${escapeCefExt(r.ts)}`,
      `suser=${escapeCefExt(r.actor)}`,
      `cs1=${escapeCefExt(r.target || '')}`,
      `cs1Label=resource`,
      `cn1=${r.seq}`,
      `cn1Label=seq`,
      `cs2=${escapeCefExt(r.hash)}`,
      `cs2Label=sha256`,
    ].join(' ');
    return head + ext;
  }).join('\n') + (records.length ? '\n' : '');
}

function formatLeef(records) {
  return records.map((r) => {
    const head = `LEEF:2.0|SSP|hashchain-audit-log|1.0|${escapeLeef(r.type)}|`;
    const attrs = [
      `devTime=${escapeLeef(r.ts)}`,
      `usrName=${escapeLeef(r.actor)}`,
      `resource=${escapeLeef(r.target || '')}`,
      `outcome=${escapeLeef(r.outcome || 'recorded')}`,
      `seq=${r.seq}`,
      `hash=${escapeLeef(r.hash)}`,
    ].join('\t');
    return head + attrs;
  }).join('\n') + (records.length ? '\n' : '');
}

function formatOcsf(records) {
  return records.map((r) => {
    const siem = toSiem(r);
    return {
      class_uid: 6003,
      category_uid: 6,
      activity_name: r.type,
      time: Date.parse(r.ts) || 0,
      actor: { user: { name: r.actor } },
      resource: { name: r.target },
      status: r.outcome || 'unknown',
      'audit.schema': siem['audit.schema'],
      integrity: { seq: r.seq, hash: r.hash, prev: r.prev },
    };
  });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('append_audit_event', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      process.env.SSP_DATA_DIR = dataDir;
      const opts = streamOpts(dataDir, args?.stream);
      const rec = appendEvent({
        type: String(args.action || '').trim(),
        actor: String(args.actor || '').trim(),
        target: args.resource !== undefined ? String(args.resource) : null,
        outcome: args.outcome !== undefined ? String(args.outcome) : 'success',
        detail: args.details,
        evidence: args.details !== undefined ? args.details : null,
      }, opts);
      return {
        ok: true,
        stream: args?.stream || 'default',
        record: rec,
      };
    }),

    mkTool('verify_audit_hashchain', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      process.env.SSP_DATA_DIR = dataDir;
      const opts = streamOpts(dataDir, args?.stream);
      const res = verifyLog(opts);
      return {
        stream: args?.stream || 'default',
        ...res,
        errors: res.firstBad ? [res.firstBad] : [],
      };
    }),

    mkTool('export_audit_siem', async (args, { dataDir, sandbox }) => {
      guardPaths(args, sandbox);
      process.env.SSP_DATA_DIR = dataDir;
      // Handle probe call { out_path: '.' } cleanly
      let absOut = null;
      if (args?.out_path) {
        const resolved = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: true });
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(resolved), count: 0 };
        }
        absOut = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
      }
      const opts = streamOpts(dataDir, args?.stream);
      const raw = exportEvents({
        ...opts,
        format: 'json',
        siem: false,
        from: args?.since,
        limit: args?.limit,
      });
      const records = JSON.parse(raw.data || '[]');
      const fmt = String(args?.format || 'ndjson').toLowerCase();
      let payload;
      if (fmt === 'cef') payload = formatCef(records);
      else if (fmt === 'leef') payload = formatLeef(records);
      else if (fmt === 'ocsf') payload = JSON.stringify(formatOcsf(records), null, 2);
      else if (fmt === 'ndjson' || fmt === 'jsonl') payload = records.map((r) => JSON.stringify(toSiem(r))).join('\n') + (records.length ? '\n' : '');
      else throw new Error(`Unsupported SIEM format: ${fmt} (expected cef | leef | ocsf | ndjson)`);

      let outRel = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, payload, 'utf8');
        outRel = sandbox.toRelative(absOut);
      }
      return {
        format: fmt,
        count: records.length,
        out_path: outRel,
        data: outRel ? undefined : payload,
      };
    }),
  ];
}
