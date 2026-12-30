import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { createRuntimeStore } from './core/src/host/cache.js';
import { normalizeConfig } from './core/src/host/config.js';
import { API_KEY_MISSING_MESSAGE, resolveApiKey } from './core/src/host/credentials.js';
import { createFengniaoClient } from './core/src/host/fengniao-client.js';
import { formatPayloadJson, renderDimension, renderReport, renderSearch } from './core/src/host/render.js';
import { candidateRecords, countRecords, dimensionState, extractApiCode, normalizeCandidate } from './core/src/shared/company.js';
import { SEARCH_LIMIT } from './core/src/shared/constants.js';
import { DIMENSION_KEYS, DIMENSIONS, resolveReportDimensions } from './core/src/shared/dimensions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));
  const store = createRuntimeStore();

  return [
    {
      name: 'cn_enterprise_credit_dossier',
      description: map.cn_enterprise_credit_dossier.description,
      inputSchema: map.cn_enterprise_credit_dossier.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const config = normalizeConfig({
          baseUrl: input.base_url || process.env.RISKBIRD_BASE_URL || undefined,
          apiKey: input.api_key || undefined,
          timeoutMs: 10000,
        });

        const action = input.action;
        if (!action) {
          const resolved = await resolveApiKey(null, config);
          return {
            ok: true,
            action: 'status',
            data: { configured: Boolean(resolved.key), base_url: config.baseUrl, dimensions: DIMENSION_KEYS },
          };
        }

        const client = createFengniaoClient({ config, store });

        if (action === 'search_company') {
          const keyword = typeof input.keyword === 'string' ? input.keyword.trim() : '';
          if (!keyword) {
            const err = new Error('keyword 不能为空：请提供企业名称或统一社会信用代码。');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const resolved = await resolveApiKey(null, config);
          if (!resolved.key) {
            const err = new Error(API_KEY_MISSING_MESSAGE);
            err.code = 'E_NOT_CONFIGURED';
            throw err;
          }
          const { payload, cached } = await client.request({
            apiKey: resolved.key,
            endpoint: '/skills/searchHint',
            params: { key: keyword },
          });
          const candidates = candidateRecords(payload.data).slice(0, SEARCH_LIMIT).map(normalizeCandidate);
          const resultObj = { query: keyword, count: candidates.length, cached, candidates };
          const markdown = renderSearch(resultObj);
          const pi = sanitizeUntrustedText(JSON.stringify(resultObj));
          return {
            ok: true,
            action,
            data: { ...resultObj, markdown },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'query_dimension') {
          const dim = typeof input.dimension === 'string' ? input.dimension.trim() : '';
          if (!Object.hasOwn(DIMENSIONS, dim)) {
            const err = new Error(`不支持的 dimension“${dim}”；可取值：${DIMENSION_KEYS.join('、')}。`);
            err.code = 'E_INVALID_DIMENSION';
            throw err;
          }
          const entid = String(input.credit_code || input.entid || '').trim();
          if (!entid) {
            const err = new Error('credit_code (or entid) is required');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const resolved = await resolveApiKey(null, config);
          if (!resolved.key) {
            const err = new Error(API_KEY_MISSING_MESSAGE);
            err.code = 'E_NOT_CONFIGURED';
            throw err;
          }
          const spec = DIMENSIONS[dim];
          const { payload, cached } = await client.request({
            apiKey: resolved.key,
            endpoint: '/skills/dataDimension',
            params: { version: spec.version, entid },
          });
          const data = payload.data === undefined ? null : payload.data;
          const dimRes = {
            dimension: dim,
            label: spec.label.zh,
            apiCode: extractApiCode(payload) ?? 20000,
            success: payload.success !== false,
            state: dimensionState(data),
            recordCount: countRecords(data),
            cached,
            data,
            truncated: formatPayloadJson(data).truncated,
          };
          const markdown = renderDimension(dimRes);
          const pi = sanitizeUntrustedText(JSON.stringify(dimRes));
          return {
            ok: true,
            action,
            data: { ...dimRes, markdown },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'build_dossier') {
          const entid = String(input.credit_code || input.entid || '').trim();
          if (!entid) {
            const err = new Error('credit_code (or entid) is required for build_dossier');
            err.code = 'E_INVALID_INPUT';
            throw err;
          }
          const dims = resolveReportDimensions(input.preset || 'basic', input.dimensions);
          const resolved = await resolveApiKey(null, config);
          if (!resolved.key) {
            const err = new Error(API_KEY_MISSING_MESSAGE);
            err.code = 'E_NOT_CONFIGURED';
            throw err;
          }
          const sections = [];
          for (const dim of dims) {
            const spec = DIMENSIONS[dim];
            const { payload, cached } = await client.request({
              apiKey: resolved.key,
              endpoint: '/skills/dataDimension',
              params: { version: spec.version, entid },
            });
            const data = payload.data === undefined ? null : payload.data;
            sections.push({
              dimension: dim,
              label: spec.label.zh,
              apiCode: extractApiCode(payload) ?? 20000,
              success: payload.success !== false,
              state: dimensionState(data),
              recordCount: countRecords(data),
              cached,
              data,
            });
          }
          const reportObj = {
            entid,
            companyName: input.company_name || sections[0]?.data?.entName || entid,
            preset: input.preset || 'basic',
            dimensions: dims,
            sections,
          };
          const markdown = renderReport(reportObj);
          const pi = sanitizeUntrustedText(JSON.stringify(reportObj));
          return {
            ok: true,
            action,
            data: { ...reportObj, markdown },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        throw new Error(`Unsupported action: ${action}`);
      },
    },
  ];
}
