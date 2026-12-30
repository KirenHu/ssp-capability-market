import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  parseResources,
  parseJsonResources,
  referencesOf,
  signRequest,
  AdmZip,
  JSONPath,
  z,
  setSspDataDir,
  readStoredPair,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function redactSk(text, sk) {
  const s = String(text ?? '');
  if (!sk) return s;
  return s.split(sk).join('[REDACTED]');
}

function validateEndpoint(raw) {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!v) throw Object.assign(new Error('Huawei Cloud RFS endpoint is required'), { code: 'E_INVALID_URL' });
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid RFS endpoint URL: ${v}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) RFS endpoint: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return v;
}

function collectSandboxedFiles(sandbox, dirAbs) {
  const files = [];
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirAbs, entry.name);
    const real = sandbox.assertNoSymlinkEscape(full);
    const st = fs.statSync(real);
    if (st.isDirectory()) {
      files.push(...collectSandboxedFiles(sandbox, real));
    } else if (st.isFile()) {
      files.push(real);
    }
  }
  return files;
}

const StackNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'Invalid stack_name format');

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];
  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        setSspDataDir(sandbox.root);

        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let wsAbs = null;
        if (typeof input.workspace_dir === 'string' && input.workspace_dir.length > 0) {
          wsAbs = sandbox.resolve(input.workspace_dir, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          const creds = readStoredPair();
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(creds?.ak && creds?.sk && process.env.HUAWEICLOUD_PROJECT_ID),
              region: process.env.HUAWEICLOUD_REGION || 'cn-north-4',
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'parse_hcl') {
          const dir = sandbox.resolve(input.workspace_dir || '.', { mustExist: true, allowRoot: true });
          const allFiles = collectSandboxedFiles(sandbox, dir);
          const tfFiles = allFiles.filter((f) => f.endsWith('.tf') || f.endsWith('.hcl') || f.endsWith('.tf.json'));
          const resources = [];
          for (const f of tfFiles) {
            const content = fs.readFileSync(f, 'utf8');
            const parsed = f.endsWith('.tf.json') ? parseJsonResources(content) : parseResources(content);
            for (const r of parsed) {
              resources.push({
                file: path.relative(sandbox.root, f),
                type: r.type,
                name: r.name,
                references: referencesOf(r.body),
                body: r.body,
              });
            }
          }
          const jpExpr = typeof input.jsonpath === 'string' && input.jsonpath.trim() ? input.jsonpath.trim() : '$[*].type';
          const queried = JSONPath({ path: jpExpr, json: resources });
          return {
            ok: true,
            action,
            data: { files_scanned: tfFiles.length, resource_count: resources.length, resources, jsonpath_result: queried },
          };
        }

        if (action === 'package_artifact') {
          const dir = sandbox.resolve(input.workspace_dir || '.', { mustExist: true, allowRoot: true });
          const allFiles = collectSandboxedFiles(sandbox, dir);
          const zip = new AdmZip();
          const packed = [];
          for (const f of allFiles) {
            const relInsideWs = path.relative(dir, f);
            if (relInsideWs.endsWith('.zip')) continue;
            zip.addFile(relInsideWs.replace(/\\/g, '/'), fs.readFileSync(f));
            packed.push(relInsideWs);
          }
          const outName = input.stack_name ? `${StackNameSchema.parse(input.stack_name)}.zip` : 'iac-bundle.zip';
          const outAbs = sandbox.resolve(outName, { mustExist: false, allowRoot: false });
          zip.writeZip(outAbs);
          return {
            ok: true,
            action,
            data: {
              zip_path: path.relative(sandbox.root, outAbs),
              bytes: fs.statSync(outAbs).size,
              entries: packed,
            },
          };
        }

        if (action === 'deploy_stack' && input.approved !== true) {
          throw Object.assign(
            new Error('Approval required for Huawei Cloud deploy_stack: pass approved=true explicitly.'),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const creds = readStoredPair();
        const projectId = (process.env.HUAWEICLOUD_PROJECT_ID || '').trim();
        if (!creds?.ak || !creds?.sk || !projectId) {
          throw Object.assign(new Error('HUAWEICLOUD_AK, HUAWEICLOUD_SK, and HUAWEICLOUD_PROJECT_ID are required'), { code: 'E_AUTH_MISSING' });
        }
        const region = process.env.HUAWEICLOUD_REGION || 'cn-north-4';
        const endpoint = validateEndpoint(input.endpoint || process.env.HUAWEICLOUD_RFS_ENDPOINT || `https://rfs.${region}.myhuaweicloud.com`);

        const method = action === 'deploy_stack' ? 'POST' : 'GET';
        const targetUrl = new URL(`${endpoint}/v1/${encodeURIComponent(projectId)}/stacks`);
        let bodyStr = '';
        if (action === 'deploy_stack') {
          const stackName = StackNameSchema.parse(input.stack_name || '');
          bodyStr = JSON.stringify({ stack_name: stackName, template_body: input.template_body || '' });
        } else if (action !== 'list_stacks') {
          throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
        }

        const headers = { Host: targetUrl.host, Accept: 'application/json' };
        if (bodyStr) headers['Content-Type'] = 'application/json';
        signRequest({ method, url: targetUrl, headers, body: bodyStr, ak: creds.ak, sk: creds.sk, securityToken: creds.securityToken });

        const res = await fetch(targetUrl, {
          method,
          headers,
          ...(bodyStr ? { body: bodyStr } : {}),
          signal: AbortSignal.timeout(15000),
        });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        if (!res.ok) {
          const msg = redactSk(json?.error_msg || json?.message || text.slice(0, 200) || `HTTP ${res.status}`, creds.sk);
          throw Object.assign(new Error(`Huawei Cloud RFS API error (${res.status}): ${msg}`), { code: 'E_RFS_HTTP', status: res.status });
        }
        const pi = sanitizeUntrustedText(JSON.stringify(json ?? ''));
        return {
          ok: true,
          action,
          data: json ?? {},
          ...(pi.flagged ? { security_warnings: pi.flags } : {}),
        };
      },
    },
  ];
}
