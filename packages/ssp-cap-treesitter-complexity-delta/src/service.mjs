import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSource } from './core/lib/analyzer/index.js';
import { compareSnapshots } from './core/lib/compare.js';
import { languageForPath } from './core/lib/languages.js';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function collectSupportedFiles(rootDir, sandbox, maxFiles = 500) {
  const out = [];
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      sandbox.assertNoSymlinkEscape(full);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && languageForPath(ent.name) !== undefined) {
        const rel = sandbox.toRelative(full).split(path.sep).join('/');
        out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(rootDir);
  return out;
}

function resolveFileList(items, sandbox) {
  const out = [];
  for (const item of items) {
    if (!item || typeof item.path !== 'string') {
      throw new Error('Each file entry must include a string path.');
    }
    if (typeof item.content === 'string') {
      // Still verify path does not attempt traversal when no inline content or suspicious path
      if (item.path.includes('..') || item.path.includes('\0') || path.isAbsolute(item.path)) {
        sandbox.resolve(item.path, { mustExist: false });
      }
      out.push({ path: item.path, content: item.content });
    } else {
      const abs = sandbox.resolve(item.path, { mustExist: true, allowRoot: false });
      out.push({ path: sandbox.toRelative(abs).split(path.sep).join('/'), content: fs.readFileSync(abs, 'utf8') });
    }
  }
  return out;
}

function toSnapshot(fileEntries) {
  const files = {};
  for (const f of fileEntries) {
    files[f.path] = {
      status: 'ok',
      source: f.content,
      hash: crypto.createHash('sha256').update(f.content).digest('hex'),
    };
  }
  return { files, ignore_rules: {} };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('ast_complexity_analyze', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      let entries = [];
      if (typeof args?.dir_path === 'string') {
        const absDir = sandbox.resolve(args.dir_path, { mustExist: true });
        const st = fs.statSync(absDir);
        if (st.isDirectory()) {
          entries = collectSupportedFiles(absDir, sandbox);
        } else {
          entries = [{ path: sandbox.toRelative(absDir).split(path.sep).join('/'), content: fs.readFileSync(absDir, 'utf8') }];
        }
      } else if (Array.isArray(args?.files)) {
        entries = resolveFileList(args.files, sandbox);
      } else {
        return { results: [], files_scanned: 0, prompt_injection_flags: [] };
      }

      const results = [];
      const piFlags = [];
      for (const f of entries) {
        const san = sanitizeUntrustedText(f.path, { field: 'file_path' });
        if (san.flagged) piFlags.push(...san.flags);
        const res = await analyzeSource(f.path, f.content);
        if (res === undefined) {
          results.push({ path: f.path, status: 'unsupported', reason: 'unsupported_language' });
        } else {
          results.push({ path: f.path, ...res });
        }
      }
      return { results, files_scanned: entries.length, prompt_injection_flags: piFlags };
    }),

    mk('ast_complexity_delta', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      if (!Array.isArray(args?.before_files) || !Array.isArray(args?.after_files)) {
        throw new Error('before_files and after_files arrays are required.');
      }
      const beforeResolved = resolveFileList(args.before_files, sandbox);
      const afterResolved = resolveFileList(args.after_files, sandbox);
      const report = await compareSnapshots({
        report_id: 'ssp-delta-1',
        session_id: 'ssp-session',
        turn: 1,
        start_seq: 0,
        end_seq: 1,
        before: toSnapshot(beforeResolved),
        after: toSnapshot(afterResolved),
      });
      const files = report.files || [];
      let addedScopes = 0;
      let modifiedScopes = 0;
      let removedScopes = 0;
      let maxCyclomaticDelta = 0;
      for (const f of files) {
        for (const c of f.changes || []) {
          if (c.change === 'added') addedScopes += 1;
          else if (c.change === 'modified') modifiedScopes += 1;
          else if (c.change === 'removed') removedScopes += 1;
          if (c.delta && typeof c.delta.cyclomatic === 'number' && c.delta.cyclomatic > maxCyclomaticDelta) {
            maxCyclomaticDelta = c.delta.cyclomatic;
          }
        }
      }
      return {
        files,
        summary: {
          file_count: files.length,
          added_scopes: addedScopes,
          modified_scopes: modifiedScopes,
          removed_scopes: removedScopes,
          max_cyclomatic_delta: maxCyclomaticDelta,
        },
        report,
      };
    }),
  ];
}
