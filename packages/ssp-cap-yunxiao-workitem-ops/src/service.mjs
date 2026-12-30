import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { loadConfig } from './core/lib/config.js';
import { YunxiaoApi } from './core/lib/http.js';
import { listBugs } from './core/lib/list.js';
import { fetchBug } from './core/lib/detail.js';
import { changeStatus } from './core/lib/write.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function scanPromptInjection(obj) {
  const res = sanitizeUntrustedText(typeof obj === 'string' ? obj : JSON.stringify(obj ?? ''));
  return res.flags || [];
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'yunxiao_workitem_ops',
      description: map.yunxiao_workitem_ops.description,
      inputSchema: map.yunxiao_workitem_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        let resolvedConfigFile = '';
        if (typeof input.config_file === 'string' && input.config_file.length > 0) {
          const resolved = sandbox.resolve(input.config_file, { mustExist: false, allowRoot: true });
          if (resolved !== sandbox.root) resolvedConfigFile = resolved;
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.YUNXIAO_TOKEN),
              host: input.host || process.env.YUNXIAO_HOST || 'https://openapi-rdc.aliyuncs.com',
              sandbox_root_ready: true,
            },
          };
        }

        const cfg = loadConfig({
          configFile: resolvedConfigFile,
          overrides: {
            host: input.host || process.env.YUNXIAO_HOST,
            organizationId: input.organization_id || process.env.YUNXIAO_ORG_ID,
            projectId: input.project_id,
            write: { enabled: input.write_enabled === true },
          },
        });
        const api = new YunxiaoApi(cfg, process.env);

        let data;
        if (action === 'list_workitems') {
          data = await listBugs(api, {
            status: input.status_name,
            keyword: input.keyword,
            sprint: input.sprint,
            assignee: input.assignee,
            limit: input.limit,
          });
        } else if (action === 'get_detail') {
          if (!input.workitem_id) throw new Error('workitem_id is required');
          data = await fetchBug(api, String(input.workitem_id));
        } else if (action === 'change_status') {
          if (!input.workitem_id) throw new Error('workitem_id is required');
          data = await changeStatus(api, {
            identifier: String(input.workitem_id),
            status: input.status_name,
          });
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }

        const piFindings = scanPromptInjection(data);
        return {
          ok: true,
          action,
          data,
          ...(piFindings.length > 0 ? { security_warnings: piFindings } : {}),
        };
      },
    },
  ];
}
