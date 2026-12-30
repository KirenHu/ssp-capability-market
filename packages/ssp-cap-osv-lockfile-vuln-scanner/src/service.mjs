/**
 * SSP Service Adapter for ssp-cap-osv-lockfile-vuln-scanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ecosystemForFile, parseLockfile, SKIP_DIRECTORIES } from './core/lib/lockfile-parsers.js';
import { OSV_BATCH_URL, OSV_VULN_URL, queryOsvBatch } from './core/lib/osv-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const SEVERITY_RANK = { low: 1, medium: 2, high: 3, critical: 4, unknown: 0 };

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

function walkLockfiles(rootDir, sandbox, out = [], skippedSymlinks = []) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        sandbox.assertNoSymlinkEscape(full);
      } catch {
        skippedSymlinks.push(sandbox.toRelative(full));
        continue;
      }
      const real = fs.realpathSync(full);
      const st = fs.statSync(real);
      if (st.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) walkLockfiles(real, sandbox, out, skippedSymlinks);
      } else if (ecosystemForFile(entry.name)) {
        out.push({ abs: real, rel: sandbox.toRelative(full), name: entry.name });
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      walkLockfiles(full, sandbox, out, skippedSymlinks);
    } else if (entry.isFile() && ecosystemForFile(entry.name)) {
      out.push({ abs: full, rel: sandbox.toRelative(full), name: entry.name });
    }
  }
  return { files: out, skippedSymlinks };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('osv_scan_lockfiles', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const repoRel = typeof input.repo_dir === 'string' && input.repo_dir.trim() !== '' ? input.repo_dir : '.';
      const repoAbs = sandbox.resolve(repoRel, { mustExist: true, allowRoot: true });
      const st = fs.statSync(repoAbs);

      const lockfiles = [];
      const skippedSymlinks = [];
      if (st.isDirectory()) {
        walkLockfiles(repoAbs, sandbox, lockfiles, skippedSymlinks);
      } else {
        sandbox.assertNoSymlinkEscape(repoAbs);
        lockfiles.push({ abs: repoAbs, rel: sandbox.toRelative(repoAbs), name: path.basename(repoAbs) });
      }

      const packages = [];
      const parseErrors = [];
      for (const lf of lockfiles) {
        try {
          const content = fs.readFileSync(lf.abs, 'utf8');
          const parsed = parseLockfile(lf.name, content);
          if (parsed.parseError) {
            parseErrors.push({ file: lf.rel, error: parsed.parseError });
          }
          for (const p of parsed.entries || []) {
            packages.push({ ecosystem: parsed.ecosystem, ...p, lockfile: lf.rel });
          }
        } catch (err) {
          parseErrors.push({ file: lf.rel, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (packages.length === 0) {
        return {
          ok: true,
          repo_dir: sandbox.toRelative(repoAbs),
          lockfiles_scanned: lockfiles.length,
          packages_found: 0,
          vulnerabilities: [],
          parse_errors: parseErrors,
          skipped_symlinks: skippedSymlinks,
          transport_failures: [],
          all_failed: false,
          prompt_injection_flags: [],
        };
      }

      const baseRaw = input.osv_base_url || process.env.OSV_API_BASE || '';
      const base = baseRaw ? String(baseRaw).replace(/\/+$/, '') : '';
      const batchUrl = base ? `${base}/v1/querybatch` : OSV_BATCH_URL;
      const vulnBaseUrl = base ? `${base}/v1/vulns` : OSV_VULN_URL;

      const batchRes = await queryOsvBatch(packages, {
        batchUrl,
        vulnBaseUrl,
        timeoutMs: input.timeout_ms ?? 15_000,
        maxAttempts: input.max_attempts ?? 2,
      });

      const minSevRank = SEVERITY_RANK[String(input.min_severity || 'low').toLowerCase()] ?? 0;
      const vulnerabilities = [];
      const promptFlags = [];
      batchRes.queries.forEach((q, idx) => {
        const normVulns = batchRes.vulnsByQuery[idx] || [];
        for (const norm of normVulns) {
          if ((SEVERITY_RANK[norm.severity] ?? 0) < minSevRank) continue;
          const scan = sandbox.sanitizeUntrustedText(norm.summary || '', { field: `osv.${norm.id}` });
          if (scan.flagged) promptFlags.push(...scan.flags);
          vulnerabilities.push({
            ecosystem: q.ecosystem,
            package: q.name,
            version: q.version,
            ...norm,
          });
        }
      });

      return {
        ok: !batchRes.allFailed,
        repo_dir: sandbox.toRelative(repoAbs),
        lockfiles_scanned: lockfiles.length,
        packages_found: packages.length,
        unique_queries: batchRes.queries.length,
        vulnerability_count: vulnerabilities.length,
        vulnerabilities,
        parse_errors: parseErrors,
        skipped_symlinks: skippedSymlinks,
        transport_failures: batchRes.failures,
        all_failed: batchRes.allFailed,
        prompt_injection_flags: promptFlags,
      };
    }),
  ];
}
