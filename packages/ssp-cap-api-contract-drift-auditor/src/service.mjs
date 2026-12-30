/**
 * SSP Service Adapter for ssp-cap-api-contract-drift-auditor
 * Offline-only static API route & OpenAPI 3-way drift auditor strictly bound to --data sandbox.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const ENGINE_BIN = path.join(PKG_ROOT, 'vendor', 'runtime', 'pactpulse.cjs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertTreeNoSymlinkEscape(dir, sandbox, flags, maxScanFiles = 200) {
  let scanned = 0;
  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) {
        sandbox.assertNoSymlinkEscape(full);
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.state') continue;
        walk(full);
      } else if (entry.isFile() && scanned < maxScanFiles && /\.(ya?ml|json|ts|tsx|js|jsx|mjs|py|go|java)$/i.test(entry.name)) {
        scanned += 1;
        try {
          const st = fs.statSync(full);
          if (st.size <= 256 * 1024) {
            const text = fs.readFileSync(full, 'utf8');
            const san = sanitizeUntrustedText(text, { field: sandbox.toRelative(full), maxLength: 65536 });
            if (san.flagged) flags.push(...san.flags);
          }
        } catch {}
      }
    }
  }
  walk(dir);
}

function invokeEngineMcp(toolName, toolArgs, dataDir) {
  const stateDir = path.join(dataDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const reqs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ssp-bridge', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: toolArgs } },
  ];
  const res = spawnSync('node', [ENGINE_BIN, 'mcp'], {
    input: reqs.map((r) => JSON.stringify(r)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 20 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: dataDir,
      YUNFAN_HOME: dataDir,
      PACTPULSE_HOME: stateDir,
      DO_NOT_TRACK: '1',
      YUNFAN_NO_ATTRIBUTION: '1',
    },
  });
  if (res.error) throw new Error(`API contract auditor error: ${res.error.message}`);
  const lines = (res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let callResp = null;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.id === 2) { callResp = parsed; break; }
    } catch {}
  }
  if (!callResp) {
    throw new Error(`API contract auditor returned no response: ${(res.stderr || res.stdout || '').slice(0, 400)}`);
  }
  if (callResp.error) {
    throw new Error(callResp.error.message || 'API contract auditor RPC error');
  }
  const textPayload = callResp.result?.content?.[0]?.text || '';
  if (callResp.result?.isError) {
    throw new Error(textPayload || 'API contract auditor tool error');
  }
  try {
    return JSON.parse(textPayload);
  } catch {
    const firstBrace = textPayload.indexOf('{');
    if (firstBrace >= 0) {
      try { return JSON.parse(textPayload.slice(firstBrace)); } catch {}
    }
    return { raw_text: textPayload };
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('scan_api_endpoints', async (args, { dataDir, sandbox }) => {
      const repoAbs = sandbox.resolve(args.repo_path, { mustExist: true, allowRoot: true });
      if (!fs.statSync(repoAbs).isDirectory()) {
        throw new Error(`repo_path must be a directory: ${args.repo_path}`);
      }
      const injectionFlags = [];
      assertTreeNoSymlinkEscape(repoAbs, sandbox, injectionFlags);
      const raw = invokeEngineMcp(
        'pactpulse_scan_endpoints',
        {
          repoPath: repoAbs,
          ...(args.path_contains ? { pathContains: args.path_contains } : {}),
        },
        dataDir
      );
      const endpoints = raw.backendRoutes || raw.endpoints || raw.routes || raw.backend || [];
      const callers = raw.frontendCallers || raw.callers || raw.frontend || [];
      return {
        endpoints,
        callers,
        summary: raw.summary || {
          endpoint_count: endpoints.length,
          caller_count: callers.length,
        },
        engine_detail: raw,
        prompt_injection_flags: injectionFlags,
      };
    }),

    mk('check_contract_drift', async (args, { dataDir, sandbox }) => {
      const repoAbs = sandbox.resolve(args.repo_path, { mustExist: true, allowRoot: true });
      if (!fs.statSync(repoAbs).isDirectory()) {
        throw new Error(`repo_path must be a directory: ${args.repo_path}`);
      }
      const injectionFlags = [];
      assertTreeNoSymlinkEscape(repoAbs, sandbox, injectionFlags);

      let openApiAbs;
      if (args.openapi_path) {
        openApiAbs = sandbox.resolve(args.openapi_path, { mustExist: true, allowRoot: false });
        const oaText = fs.readFileSync(openApiAbs, 'utf8');
        const san = sanitizeUntrustedText(oaText, { field: sandbox.toRelative(openApiAbs), maxLength: 200000 });
        if (san.flagged) injectionFlags.push(...san.flags);
      }

      const raw = invokeEngineMcp(
        'pactpulse_check_drift',
        {
          repoPath: repoAbs,
          ...(openApiAbs ? { openApiPath: openApiAbs } : {}),
        },
        dataDir
      );
      let findings = raw.findings || raw.drifts || raw.issues || [];
      let summary = raw.summary || null;

      if (findings.length === 0 && typeof raw.raw_text === 'string') {
        const parsed = [];
        for (const line of raw.raw_text.split('\n')) {
          const m = /^-\s+\[([A-Z0-9_]+)\]\s+(.+?):\s+(.+)$/.exec(line.trim());
          if (m) {
            parsed.push({ code: m[1], target: m[2].trim(), message: m[3].trim() });
          }
        }
        findings = parsed;
        const headerM = /score="([^"]+)"\s+routes="(\d+)"\s+aligned="(\d+)"\s+errors="(\d+)"\s+warnings="(\d+)"/.exec(raw.raw_text);
        if (headerM) {
          summary = {
            score: headerM[1],
            routes: Number(headerM[2]),
            aligned: Number(headerM[3]),
            errors: Number(headerM[4]),
            warnings: Number(headerM[5]),
            finding_count: findings.length,
          };
        }
      }

      return {
        findings,
        summary: summary || { finding_count: findings.length },
        warnings: raw.warnings || [],
        engine_detail: raw,
        prompt_injection_flags: injectionFlags,
      };
    }),
  ];
}
