import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

function scanObjectForPromptInjection(obj) {
  const res = sanitizeUntrustedText(typeof obj === 'string' ? obj : JSON.stringify(obj ?? ''));
  return res.flags || [];
}
import { FeishuClient, validateFeishuBaseUrl } from './core/lib/client.js';
import { renderBarChart } from './core/lib/png.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function makeClient(input) {
  const baseUrl = validateFeishuBaseUrl(input?.base_url || process.env.FEISHU_BASE_URL || 'https://open.feishu.cn');
  return new FeishuClient({
    appId: process.env.FEISHU_APP_ID || '',
    appSecret: process.env.FEISHU_APP_SECRET || '',
    baseUrl,
  });
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'feishu_docx_and_wiki_ops',
      description: map.feishu_docx_and_wiki_ops.description,
      inputSchema: map.feishu_docx_and_wiki_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedOutPng = null;
        if (typeof input.out_png_path === 'string' && input.out_png_path.length > 0) {
          resolvedOutPng = sandbox.resolve(input.out_png_path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          const baseUrl = validateFeishuBaseUrl(input.base_url || process.env.FEISHU_BASE_URL || 'https://open.feishu.cn');
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET),
              base_url: baseUrl,
              sandbox_root_ready: true,
            },
          };
        }

        if (action === 'render_chart_png') {
          const spec = input.chart_spec && typeof input.chart_spec === 'object' ? input.chart_spec : {};
          const width = Math.min(Math.max(Number(spec.width) || 900, 120), 2400);
          const height = Math.min(Math.max(Number(spec.height) || 520, 120), 1800);
          const rawValues = Array.isArray(spec.values) ? spec.values : [];
          const values = rawValues.map((v) => {
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 ? n : 0;
          });
          const pngBuf = renderBarChart({
            title: String(spec.title || ''),
            categories: Array.isArray(spec.categories) ? spec.categories.map(String) : [],
            values,
            width,
            height,
          });
          const relTarget = input.out_png_path && input.out_png_path !== '.' ? input.out_png_path : 'chart.png';
          const outAbs = sandbox.resolve(relTarget, { mustExist: false, allowRoot: false });
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          fs.writeFileSync(outAbs, pngBuf);
          return {
            ok: true,
            action,
            data: {
              out_png_path: path.relative(sandbox.root, outAbs),
              bytes: pngBuf.length,
              width,
              height,
              clamped_negative_values: rawValues.filter((v) => Number(v) < 0).length,
            },
          };
        }

        const client = makeClient(input);
        let data;
        if (action === 'create_document') {
          data = await client.createDocument(String(input.title || 'Untitled'), Array.isArray(input.blocks) ? input.blocks.map((b) => (typeof b === 'string' ? b : b.text || '')) : []);
        } else if (action === 'read_document') {
          if (!input.document_id) throw new Error('document_id is required');
          data = await client.readDocument(String(input.document_id));
        } else if (action === 'read_blocks') {
          if (!input.document_id) throw new Error('document_id is required');
          data = { document_id: String(input.document_id), blocks: await client.readDocumentBlocks(String(input.document_id)) };
        } else if (action === 'append_blocks') {
          if (!input.document_id) throw new Error('document_id is required');
          data = await client.appendBlocks(String(input.document_id), Array.isArray(input.blocks) ? input.blocks : []);
        } else if (action === 'resolve_wiki_node') {
          if (!input.wiki_token) throw new Error('wiki_token is required');
          data = { node: await client.getWikiNode(String(input.wiki_token)) };
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }

        const piFindings = scanObjectForPromptInjection(data);
        return {
          ok: true,
          action,
          data,
          ...(piFindings.length > 0 ? { security_warnings: piFindings } : {}),
        };
      },
    },
    {
      name: 'feishu_bitable_ops',
      description: map.feishu_bitable_ops.description,
      inputSchema: map.feishu_bitable_ops.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        if (!action) {
          const baseUrl = validateFeishuBaseUrl(input.base_url || process.env.FEISHU_BASE_URL || 'https://open.feishu.cn');
          return { ok: true, action: 'status', data: { configured: Boolean(process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET), base_url: baseUrl } };
        }
        const client = makeClient(input);
        let data;
        if (action === 'list_tables') {
          if (!input.app_token) throw new Error('app_token is required');
          data = await client.listBitableTables(String(input.app_token));
        } else if (action === 'list_fields') {
          if (!input.app_token || !input.table_id) throw new Error('app_token and table_id are required');
          data = await client.listBitableFields(String(input.app_token), String(input.table_id));
        } else if (action === 'read_records') {
          if (!input.app_token || !input.table_id) throw new Error('app_token and table_id are required');
          data = await client.listBitableRecords(String(input.app_token), String(input.table_id));
        } else if (action === 'write_record') {
          if (!input.app_token || !input.table_id) throw new Error('app_token and table_id are required');
          data = await client.createBitableRecord(String(input.app_token), String(input.table_id), input.fields || {});
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }
        return { ok: true, action, data };
      },
    },
  ];
}
