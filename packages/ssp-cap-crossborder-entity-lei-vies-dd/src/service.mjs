import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { assess, buildFacts, verdict } from './core/lib/assess.js';
import { buildDossier } from './core/lib/dossier.js';
import { getEntity, searchEntities } from './core/lib/gleif.js';
import { checkVat } from './core/lib/vies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateBaseOverride(raw, label) {
  if (!raw) return null;
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    const err = new Error(`Invalid ${label}: ${raw}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  const isLoop = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoop)) {
    const err = new Error(`Rejected unsafe ${label} protocol: ${u.protocol}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

async function withOverrides(input, fn) {
  const prevGleif = process.env.GLEIF_API_BASE;
  const prevVies = process.env.VIES_API_BASE;
  try {
    if (input.gleif_base_url) process.env.GLEIF_API_BASE = validateBaseOverride(input.gleif_base_url, 'gleif_base_url');
    if (input.vies_base_url) process.env.VIES_API_BASE = validateBaseOverride(input.vies_base_url, 'vies_base_url');
    return await fn();
  } finally {
    if (prevGleif === undefined) delete process.env.GLEIF_API_BASE; else process.env.GLEIF_API_BASE = prevGleif;
    if (prevVies === undefined) delete process.env.VIES_API_BASE; else process.env.VIES_API_BASE = prevVies;
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'crossborder_entity_dd_verify',
      description: map.crossborder_entity_dd_verify.description,
      inputSchema: map.crossborder_entity_dd_verify.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              gleif_base: process.env.GLEIF_API_BASE || 'https://api.gleif.org/api/v1',
              vies_base: process.env.VIES_API_BASE || 'https://ec.europa.eu/taxation_customs/vies/rest-api',
              rules_loaded: fs.existsSync(path.join(__dirname, 'core', 'rules', 'risk-rules.json')),
            },
          };
        }

        return withOverrides(input, async () => {
          if (action === 'search_lei') {
            const q = String(input.query || '').trim();
            if (!q) {
              const err = new Error('query is required for search_lei');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            const res = await searchEntities(q, input.country_code);
            const pi = sanitizeUntrustedText(JSON.stringify(res));
            return { ok: true, action, data: res, ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}) };
          }

          if (action === 'build_dossier') {
            const lei = String(input.lei || '').trim().toUpperCase();
            if (!/^[A-Z0-9]{20}$/.test(lei)) {
              const err = new Error(`Invalid LEI format (must be 20 alphanumeric characters): ${lei}`);
              err.code = 'E_INVALID_LEI';
              throw err;
            }
            const entity = await getEntity(lei);
            const markdown = await buildDossier(lei, { vat: input.vat_number, vatCountry: input.country_code });
            let assessment = null;
            if (entity) {
              const facts = buildFacts(entity, {});
              const assessed = assess(facts);
              assessment = { ...assessed, verdict: verdict(assessed.worst) };
            }
            const pi = sanitizeUntrustedText(markdown);
            return {
              ok: true,
              action,
              data: { lei, found: Boolean(entity), entity, assessment, markdown },
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          }

          if (action === 'check_eu_vat') {
            const res = await checkVat(input.vat_number || '', input.country_code);
            return { ok: true, action, data: res };
          }

          throw new Error(`Unsupported action: ${action}`);
        });
      },
    },
  ];
}
