import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  USGS_FEED_URL,
  NOAA_FEED_URL,
  parseUsgsEntries,
  parseNoaaEntries,
} from './core/lib/global-sources.js';
import { NMC_LIST_URL, parseNmcList } from './core/lib/nmc-source.js';
import { WOLFX_REST_BASE } from './core/lib/wolfx-source.js';
import { parseAtomEntries, createFetchText, DEFAULT_SEEN_TTL_MS } from './core/lib/poller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateFeedUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw Object.assign(new Error(`Invalid feed URL: ${raw}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) feed URL: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return u.href;
}

function stripAndFlagXxe(xmlText) {
  const raw = String(xmlText ?? '');
  const hasDoctype = /<!DOCTYPE\b|<!ENTITY\b/i.test(raw);
  // Strip any DOCTYPE / ENTITY declaration so external entities can never be expanded or reflected
  const cleaned = raw.replace(/<!DOCTYPE[\s\S]*?(?:\]\s*>|>)/gi, '').replace(/<!ENTITY[\s\S]*?>/gi, '');
  return { cleaned, hasDoctype };
}

function normalizeUsgsEntry(entry, minMagnitude) {
  let feat = {};
  try { feat = JSON.parse(entry.payload || '{}'); } catch { feat = {}; }
  const props = feat?.properties && typeof feat.properties === 'object' ? feat.properties : {};
  const rawMag = props.mag;
  const mag = (typeof rawMag === 'number' && Number.isFinite(rawMag)) ? rawMag : null;
  if (mag === null) return null;
  if (mag < minMagnitude) return null;
  const coords = Array.isArray(feat?.geometry?.coordinates) && feat.geometry.coordinates.length >= 2
    ? feat.geometry.coordinates.map((c) => (Number.isFinite(Number(c)) ? Number(c) : 0))
    : null;
  return {
    id: `usgs:${entry.id}`,
    source: 'usgs',
    title: entry.title || String(props.place || ''),
    magnitude: mag,
    coordinates: coords,
    updated: entry.updated || '',
  };
}

function loadSeenStore(seenFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* fresh store */ }
  return {};
}

function saveSeenStore(seenFile, store, ttlMs = DEFAULT_SEEN_TTL_MS) {
  const now = Date.now();
  const pruned = {};
  for (const [k, ts] of Object.entries(store)) {
    if (typeof ts === 'number' && now - ts < ttlMs) pruned[k] = ts;
  }
  fs.mkdirSync(path.dirname(seenFile), { recursive: true });
  fs.writeFileSync(seenFile, JSON.stringify(pruned, null, 2) + '\n', 'utf8');
}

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
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }

        const seenFile = sandbox.resolve('disaster-alerts/seen.json', { mustExist: false, allowRoot: false });
        const action = input.action;
        if (!action) {
          const seen = loadSeenStore(seenFile);
          return {
            ok: true,
            action: 'status',
            alerts: [],
            source_errors: [],
            data: {
              seen_count: Object.keys(seen).length,
              seen_store: path.relative(sandbox.root, seenFile),
              sandbox_root_ready: true,
            },
          };
        }

        const minMag = Number.isFinite(Number(input.min_magnitude)) ? Number(input.min_magnitude) : 4;

        if (action === 'parse_usgs_geojson') {
          const entries = parseUsgsEntries(String(input.raw_payload ?? ''));
          const alerts = entries.map((e) => normalizeUsgsEntry(e, minMag)).filter(Boolean);
          const pi = sanitizeUntrustedText(JSON.stringify(alerts));
          return {
            ok: true,
            action,
            alerts,
            source_errors: [],
            ...(pi.flagged ? { security_warnings: pi.flags } : {}),
          };
        }

        if (action === 'parse_atom_feed') {
          const { cleaned, hasDoctype } = stripAndFlagXxe(String(input.raw_payload ?? ''));
          const entries = parseAtomEntries(cleaned);
          const pi = sanitizeUntrustedText(JSON.stringify(entries));
          return {
            ok: true,
            action,
            alerts: entries.map((e) => ({ id: e.id, source: 'atom', title: e.title, updated: e.updated, detail_url: e.detailUrl })),
            source_errors: [],
            xxe_doctype_stripped: hasDoctype,
            ...(pi.flagged ? { security_warnings: pi.flags } : {}),
          };
        }

        if (action === 'fetch_alerts') {
          const sources = Array.isArray(input.sources) && input.sources.length > 0 ? input.sources : ['usgs'];
          const overrides = input.source_url_overrides && typeof input.source_url_overrides === 'object' ? input.source_url_overrides : {};
          const fetchText = createFetchText({ timeoutMs: 8000 });
          const seen = loadSeenStore(seenFile);
          const now = Date.now();
          const newAlerts = [];
          const sourceErrors = [];
          let deduplicatedCount = 0;

          for (const src of sources) {
            try {
              if (src === 'usgs') {
                const url = validateFeedUrl(overrides.usgs || USGS_FEED_URL);
                const text = await fetchText(url);
                const entries = parseUsgsEntries(text);
                for (const e of entries) {
                  const norm = normalizeUsgsEntry(e, minMag);
                  if (!norm) continue;
                  if (seen[norm.id]) { deduplicatedCount += 1; continue; }
                  seen[norm.id] = now;
                  newAlerts.push(norm);
                }
              } else if (src === 'noaa') {
                const url = validateFeedUrl(overrides.noaa || NOAA_FEED_URL);
                const text = await fetchText(url);
                const { cleaned } = stripAndFlagXxe(text);
                const entries = parseNoaaEntries(cleaned);
                for (const e of entries) {
                  const key = `noaa:${e.id}`;
                  if (seen[key]) { deduplicatedCount += 1; continue; }
                  seen[key] = now;
                  newAlerts.push({ id: key, source: 'noaa', title: e.title, updated: e.updated, detail_url: e.detailUrl });
                }
              } else if (src === 'nmc') {
                const url = validateFeedUrl(overrides.nmc || NMC_LIST_URL);
                const text = await fetchText(url);
                const list = parseNmcList(text);
                for (const rec of list) {
                  const key = `nmc:${rec.alertid || rec.id || rec.title}`;
                  if (seen[key]) { deduplicatedCount += 1; continue; }
                  seen[key] = now;
                  newAlerts.push({ id: key, source: 'nmc', title: rec.title || '', level: rec.level || '', updated: rec.issuetime || '' });
                }
              } else if (src === 'wolfx') {
                const url = validateFeedUrl(overrides.wolfx || `${WOLFX_REST_BASE}cenc_eqlist.json`);
                const text = await fetchText(url);
                const parsed = JSON.parse(text);
                const rows = Array.isArray(parsed) ? parsed : Object.values(parsed || {}).filter((v) => v && typeof v === 'object');
                for (const row of rows) {
                  const mag = Number(row.magnitude ?? row.mag);
                  if (Number.isFinite(mag) && mag < minMag) continue;
                  const key = `wolfx:${row.EventID || row.id || row.time}`;
                  if (seen[key]) { deduplicatedCount += 1; continue; }
                  seen[key] = now;
                  newAlerts.push({ id: key, source: 'wolfx', title: row.location || row.title || '', magnitude: Number.isFinite(mag) ? mag : null, updated: row.time || '' });
                }
              } else {
                sourceErrors.push({ source: src, error: `Unsupported alert source: ${src}` });
              }
            } catch (err) {
              sourceErrors.push({ source: src, error: err instanceof Error ? err.message : String(err) });
            }
          }

          saveSeenStore(seenFile, seen);
          const pi = sanitizeUntrustedText(JSON.stringify(newAlerts));
          return {
            ok: true,
            action,
            alerts: newAlerts,
            deduplicated_count: deduplicatedCount,
            source_errors: sourceErrors,
            ...(pi.flagged ? { security_warnings: pi.flags } : {}),
          };
        }

        throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
      },
    },
  ];
}
