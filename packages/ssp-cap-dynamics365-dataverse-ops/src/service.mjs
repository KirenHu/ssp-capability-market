import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';

function scanObjectForPromptInjection(obj) {
  const res = sanitizeUntrustedText(typeof obj === 'string' ? obj : JSON.stringify(obj ?? ''));
  return res.flags || [];
}
import { loadConfig, normalizeEnvironmentUrl } from './core/lib/config.js';
import {
  DataverseClient,
  setDataReadResolver,
  setDataWriteResolver,
  setMetadataReadResolver,
} from './core/lib/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertSafeEntitySet(entitySet) {
  const s = String(entitySet ?? '').trim();
  if (!s) throw new Error('entity_set is required');
  if (/(^|[\/])\.\.([\/]|$)/.test(s) || s.includes('/') || s.includes('\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Path traversal or slash in entity_set is forbidden: ${s}`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid OData entity_set identifier: ${s}`);
  }
  return s;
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
        if (typeof input.entity_set === 'string' && input.entity_set.length > 0) {
          assertSafeEntitySet(input.entity_set);
        }

        const configFile = path.join(dataDir, 'd365.config.json');
        const snapshotDir = path.join(dataDir, 'd365-snapshots');
        process.env.D365_CONFIG_FILE = configFile;
        process.env.SSP_DATA_DIR = dataDir;

        // Enforce read-only write guard by default
        setMetadataReadResolver(async () => true);
        setDataReadResolver(async () => true);
        setDataWriteResolver(async () => false);

        const action = input.action;
        if (!action) {
          const cfg = await loadConfig({ configFile, workspaceDir: snapshotDir });
          return {
            ok: true,
            action: 'status',
            data: {
              config_file: path.relative(dataDir, configFile),
              environments: Object.keys(cfg.environments || {}),
              write_guard_readonly: true,
            },
          };
        }

        let envObj;
        if (input.env_url) {
          const checked = normalizeEnvironmentUrl(input.env_url);
          if (!checked.ok) throw new Error(`Invalid env_url: ${checked.reason}`);
          envObj = {
            key: 'dev',
            label: 'dev',
            url: checked.url,
            cloud: 'public',
            authorityUrl: input.authority_url || process.env.D365_AUTHORITY_URL || undefined,
          };
        } else {
          const cfg = await loadConfig({ configFile, workspaceDir: snapshotDir });
          const envKey = cfg.defaultEnvironment;
          envObj = envKey ? cfg.environments[envKey] : null;
          if (!envObj) throw new Error('No Dataverse environment configured (provide env_url or <dataDir>/d365.config.json)');
          if (input.authority_url) envObj = { ...envObj, authorityUrl: input.authority_url };
        }

        const client = new DataverseClient(envObj, { maxRetries: 2 });

        let data;
        if (action === 'health') {
          const who = await client.requestJson(client.buildUrl('WhoAmI()'));
          const ver = await client.readVersion();
          data = { environment: envObj.key, url: envObj.url, whoami: who, version: ver ?? null };
        } else if (action === 'list_entities') {
          const top = Math.min(Math.max(Number(input.top) || 20, 1), 200);
          const page = await client.getPaged('EntityDefinitions', { $select: 'LogicalName,EntitySetName' }, top);
          data = page.records;
        } else if (action === 'query_entity') {
          const entitySet = assertSafeEntitySet(input.entity_set);
          const top = Math.min(Math.max(Number(input.top) || 20, 1), 200);
          const params = {};
          if (Array.isArray(input.select) && input.select.length > 0) params.$select = input.select.join(',');
          if (typeof input.filter === 'string' && input.filter.trim()) params.$filter = input.filter.trim();
          const page = await client.getPaged(entitySet, params, top);
          data = { entity_set: entitySet, count: page.records.length, has_more: page.hasMore, records: page.records };
        } else if (action === 'inspect_contract') {
          const entitySet = assertSafeEntitySet(input.entity_set);
          const meta = await client.requestJson(
            client.buildUrl(`EntityDefinitions(LogicalName='${entitySet.replace(/s$/, '')}')`, { $select: 'LogicalName,EntitySetName,PrimaryIdAttribute' })
          );
          fs.mkdirSync(snapshotDir, { recursive: true });
          const cacheFile = path.join(snapshotDir, `contract_${entitySet}.json`);
          fs.writeFileSync(cacheFile, JSON.stringify(meta, null, 2) + '\n', 'utf8');
          data = { entity_set: entitySet, contract: meta, cached_rel_path: path.relative(dataDir, cacheFile) };
        } else {
          throw new Error(`Unsupported Dataverse action: ${action}`);
        }

        const pi = scanObjectForPromptInjection(data);
        return {
          ok: true,
          action,
          data,
          ...(pi.length > 0 ? { security_warnings: pi } : {}),
        };
      },
    },
  ];
}
