import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

function scanObjectForPromptInjection(obj) {
  const res = sanitizeUntrustedText(typeof obj === 'string' ? obj : JSON.stringify(obj ?? ''));
  return res.flags || [];
}
import { resolveConfig } from './core/dist/config.js';
import { WeknoraAdminClient } from './core/dist/client.js';
import {
  assertKnowledgeBaseAllowed,
  assertSafeImportUrl,
  resolveKnowledgeBaseId,
  resolveSafeUploadPath,
} from './core/dist/guards.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function scrubKey(msg, apiKey) {
  if (!apiKey) return String(msg ?? '');
  return String(msg ?? '').split(apiKey).join('[REDACTED]');
}

export function createServiceTools() {
  const manifest = loadManifest();
  const def = manifest.tools[0];

  return [
    {
      name: def.name,
      description: def.description,
      inputSchema: def.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.file_path === 'string' && input.file_path.length > 0) {
          sandbox.resolve(input.file_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.WEKNORA_ADMIN_API_KEY),
              base_url: input.base_url || process.env.WEKNORA_BASE_URL || 'http://localhost:8080/api/v1',
              sandbox_ready: true,
            },
          };
        }

        const cfg = resolveConfig(
          {
            baseUrl: input.base_url || undefined,
            tenantId: input.tenant_id || undefined,
            allowedUploadRoots: [dataDir],
            allowPrivateImportUrls: input.allow_private_urls === true,
          },
          { env: process.env }
        );
        const client = new WeknoraAdminClient(cfg);
        const signal = AbortSignal.timeout(cfg.requestTimeoutMs);

        try {
          let data;
          if (action === 'list_knowledge_bases') {
            data = await client.listKnowledgeBases(signal);
          } else if (action === 'list_documents') {
            const kbId = resolveKnowledgeBaseId(input.knowledge_base_id, cfg, def.name);
            data = await client.listDocuments(kbId, {}, signal);
          } else if (action === 'get_document') {
            if (!input.document_id) throw new Error('document_id is required');
            data = await client.getDocument(String(input.document_id), signal);
          } else if (action === 'upload_file') {
            const kbId = resolveKnowledgeBaseId(input.knowledge_base_id, cfg, def.name);
            if (!input.file_path) throw new Error('file_path is required');
            const absSandboxed = sandbox.resolve(input.file_path, { mustExist: true, allowRoot: false });
            const { resolvedPath } = await resolveSafeUploadPath(absSandboxed, cfg, dataDir);
            data = await client.uploadFile(kbId, { filePath: resolvedPath }, signal);
          } else if (action === 'import_url') {
            const kbId = resolveKnowledgeBaseId(input.knowledge_base_id, cfg, def.name);
            if (!input.url) throw new Error('url is required');
            const safeUrl = assertSafeImportUrl(String(input.url), cfg, def.name);
            data = await client.importUrl(kbId, { url: safeUrl }, signal);
          } else if (action === 'search_chunks') {
            if (!input.query) throw new Error('query is required');
            if (input.knowledge_base_id) assertKnowledgeBaseAllowed(String(input.knowledge_base_id), cfg);
            const kbIds = input.knowledge_base_id ? [String(input.knowledge_base_id)] : cfg.allowedKnowledgeBaseIds;
            data = await client.search({ query: String(input.query), knowledgeBaseIds: kbIds }, signal);
          } else if (action === 'list_chunks') {
            if (!input.document_id) throw new Error('document_id is required');
            data = await client.listChunks(String(input.document_id), {}, signal);
          } else {
            throw new Error(`Unsupported WeKnora action: ${action}`);
          }

          const piFindings = scanObjectForPromptInjection(data);
          return {
            ok: true,
            action,
            data,
            ...(piFindings.length > 0 ? { security_warnings: piFindings } : {}),
          };
        } catch (err) {
          if (err instanceof SandboxError) throw err;
          const clean = new Error(scrubKey(err?.message || String(err), cfg.apiKey));
          clean.code = err?.code || (err?.status ? `E_WEKNORA_${err.status}` : 'E_WEKNORA_ERROR');
          if (err?.status) clean.status = err.status;
          throw clean;
        }
      },
    },
  ];
}
