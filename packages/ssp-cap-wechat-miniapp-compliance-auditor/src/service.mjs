import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, privacyScan, assetScan, releaseCheck } from './core/lib/scan.js';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolveProjectDir(raw, sandbox) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('project_dir is required.');
  }
  if (raw.trim().startsWith('~')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory expansion is forbidden: ${raw}`);
  }
  const abs = sandbox.resolve(raw, { mustExist: true });
  if (!fs.statSync(abs).isDirectory()) {
    throw new Error(`project_dir is not a directory: ${raw}`);
  }
  return abs;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('miniapp_privacy_audit', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const root = resolveProjectDir(args.project_dir, sandbox);
      const files = walk(root);
      const res = privacyScan(root, files, {});
      const san = sanitizeUntrustedText(res.text, { field: 'report_text' });
      return { data: res.data, text: res.text, prompt_injection_flags: san.flags };
    }),

    mk('miniapp_asset_audit', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const root = resolveProjectDir(args.project_dir, sandbox);
      const files = walk(root);
      const res = assetScan(root, files, { mainPackageLimitMB: args.limit_mb ?? 2 });
      return { data: res.data, text: res.text };
    }),

    mk('miniapp_release_audit', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const root = resolveProjectDir(args.project_dir, sandbox);
      const files = walk(root);
      const res = releaseCheck(root, files, { mainPackageLimitMB: args.limit_mb ?? 2 });
      return { data: res.data, text: res.text };
    }),
  ];
}
