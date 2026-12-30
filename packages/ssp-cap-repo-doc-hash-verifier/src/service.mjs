import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(__dirname, 'core', 'tools');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function runPyTool(relScript, pyArgs, pythonBin) {
  const exe = pythonBin || process.env.SSP_PYTHON || 'python3';
  const scriptAbs = path.join(TOOLS_DIR, relScript);
  const res = spawnSync(exe, ['-B', scriptAbs, ...pyArgs], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
    maxBuffer: 20 * 1024 * 1024,
    timeout: 120000,
  });
  let parsed = null;
  const out = (res.stdout || '').trim();
  if (out) {
    try { parsed = JSON.parse(out); } catch {
      const idx = out.indexOf('{');
      if (idx >= 0) { try { parsed = JSON.parse(out.slice(idx)); } catch {} }
    }
  }
  return {
    exit_code: res.status ?? -1,
    stdout: out,
    stderr: (res.stderr || '').trim(),
    parsed,
  };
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
    mk('repo_doc_scan', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const docsDir = input.docs_dir
        ? sandbox.resolve(input.docs_dir, { mustExist: false, allowRoot: true })
        : path.join(repoDir, 'project_docs');
      fs.mkdirSync(docsDir, { recursive: true });
      const candidateOut = path.join(docsDir, '_scan_state.candidate.json');
      const r = runPyTool('scan/scan_dirs.py', ['--json', '--candidate', candidateOut, repoDir], pythonBin);
      if (r.exit_code !== 0 && !r.parsed) {
        throw new Error(`scan_dirs failed (exit ${r.exit_code}): ${r.stderr || r.stdout}`);
      }
      return {
        ok: r.exit_code === 0,
        exit_code: r.exit_code,
        repo_dir: sandbox.toRelative(repoDir),
        candidate_path: sandbox.toRelative(candidateOut),
        result: r.parsed || { raw: r.stdout },
      };
    }),

    mk('repo_doc_verify_links_and_contract', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const docsDir = path.join(repoDir, 'project_docs');
      const linkRes = runPyTool('scan/link_check.py', ['--project-docs', docsDir, '--json'], pythonBin);
      let docRes = null;
      if (input.doc_path) {
        const docAbs = sandbox.resolve(path.isAbsolute(input.doc_path) ? input.doc_path : path.join(repoDir, input.doc_path), { mustExist: true, allowRoot: false });
        sandbox.assertNoSymlinkEscape(docAbs);
        docRes = runPyTool('validate/validate_doc.py', ['--project-root', repoDir, '--project-docs', docsDir, '--json', docAbs], pythonBin);
      }
      const linkIssues = linkRes.parsed?.issues ?? linkRes.parsed?.issue_count ?? 0;
      const hasLinkIssues = Array.isArray(linkIssues) ? linkIssues.length > 0 : Number(linkIssues) > 0;
      return {
        ok: linkRes.exit_code === 0 && !hasLinkIssues && (!docRes || docRes.exit_code === 0),
        link_check: linkRes.parsed || { exit_code: linkRes.exit_code, stdout: linkRes.stdout, stderr: linkRes.stderr },
        doc_validation: docRes ? (docRes.parsed || { exit_code: docRes.exit_code, stdout: docRes.stdout, stderr: docRes.stderr }) : null,
      };
    }),

    mk('repo_doc_sync_manifest', async (args, { sandbox, pythonBin }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardPathArgs(input, sandbox);
      const repoDir = sandbox.resolve(input.repo_dir || '.', { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(repoDir);
      const checkOnly = input.check_only === true;
      const docsDir = path.join(repoDir, 'project_docs');

      if (!checkOnly && !fs.existsSync(path.join(docsDir, '_manifest.json'))) {
        // Complete zero-to-docs pipeline: init -> dry-run scaffold -> gen_docs -> apply
        runPyTool('pipeline/sync_project_docs.py', ['--init', '--json', repoDir], pythonBin);
        const scaffoldPath = path.join(docsDir, '_scaffold.json');
        runPyTool('pipeline/sync_project_docs.py', ['--dry-run', '--scaffold-dump', scaffoldPath, '--json', repoDir], pythonBin);
        if (fs.existsSync(scaffoldPath)) {
          runPyTool('pipeline/gen_docs_from_scaffold.py', ['--scaffold', scaffoldPath, '--project-root', repoDir], pythonBin);
        }
      }
      const syncArgs = checkOnly ? ['--dry-run', '--json', repoDir] : ['--apply', '--json', repoDir];
      const r = runPyTool('pipeline/sync_project_docs.py', syncArgs, pythonBin);
      return {
        ok: r.exit_code === 0,
        exit_code: r.exit_code,
        check_only: checkOnly,
        result: r.parsed || { stdout: r.stdout, stderr: r.stderr },
      };
    }),
  ];
}
