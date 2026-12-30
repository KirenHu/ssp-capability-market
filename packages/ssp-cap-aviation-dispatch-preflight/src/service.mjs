import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { selectEnrouteAlternates } from './core/lib/alternates.js';
import { prepareBriefing } from './core/lib/briefing.js';
import { normalizeInput, PreflightError } from './core/lib/input.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertValidIcao(code, label) {
  const clean = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(clean)) {
    throw new PreflightError('invalid-icao', `Invalid ${label} ICAO code: ${String(code ?? '')}`, 400);
  }
  return clean;
}

function assertSafeFlightOrRoute(raw) {
  const s = String(raw || '').trim();
  if (!s) return;
  if (s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Illegal traversal sequence in flight_or_route: ${s}`);
  }
  if (/[^A-Za-z0-9\s\-_:]/.test(s)) {
    throw new PreflightError('invalid-input', `Malformed flight_or_route input: ${s}`, 400);
  }
}

async function withOverrides(overrides, dataDir, fn) {
  const dispatchDir = path.join(dataDir, 'dispatch');
  fs.mkdirSync(dispatchDir, { recursive: true });
  const envBackup = {
    DISPATCH_PREFLIGHT_ROUTE_MEMORY: process.env.DISPATCH_PREFLIGHT_ROUTE_MEMORY,
    DISPATCH_PREFLIGHT_ALTERNATES_MEMORY: process.env.DISPATCH_PREFLIGHT_ALTERNATES_MEMORY,
    AVIATION_WEATHER_BASE_URL: process.env.AVIATION_WEATHER_BASE_URL,
    AVIATION_NOTAM_BASE_URL: process.env.AVIATION_NOTAM_BASE_URL,
    AVIATION_ROUTE_BASE_URL: process.env.AVIATION_ROUTE_BASE_URL,
    AVIATION_FORECAST_BASE_URL: process.env.AVIATION_FORECAST_BASE_URL,
  };
  process.env.DISPATCH_PREFLIGHT_ROUTE_MEMORY = path.join(dispatchDir, 'route-memory.json');
  process.env.DISPATCH_PREFLIGHT_ALTERNATES_MEMORY = path.join(dispatchDir, 'alternates-memory.json');
  if (overrides && typeof overrides === 'object') {
    if (overrides.weather_base_url) process.env.AVIATION_WEATHER_BASE_URL = String(overrides.weather_base_url);
    if (overrides.notam_base_url) process.env.AVIATION_NOTAM_BASE_URL = String(overrides.notam_base_url);
    if (overrides.route_base_url) process.env.AVIATION_ROUTE_BASE_URL = String(overrides.route_base_url);
    if (overrides.forecast_base_url) process.env.AVIATION_FORECAST_BASE_URL = String(overrides.forecast_base_url);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'aviation_dispatch_preflight',
      description: map.aviation_dispatch_preflight.description,
      inputSchema: map.aviation_dispatch_preflight.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.flight_or_route === 'string' && input.flight_or_route.length > 0) {
          assertSafeFlightOrRoute(input.flight_or_route);
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: { windy_headless_disabled: true, route_memory_rel: 'dispatch/route-memory.json' },
          };
        }

        let dep = input.departure_icao;
        let arr = input.arrival_icao;
        if ((!dep || !arr) && typeof input.flight_or_route === 'string') {
          const m = /^([A-Za-z]{4})\s*[-\s]\s*([A-Za-z]{4})$/.exec(input.flight_or_route.trim());
          if (m) {
            dep = m[1].toUpperCase();
            arr = m[2].toUpperCase();
          }
        }

        return withOverrides(input.endpoint_overrides, dataDir, async () => {
          if (action === 'parse_flight_input') {
            if (dep) assertValidIcao(dep, 'departure_icao');
            if (arr) assertValidIcao(arr, 'arrival_icao');
            const norm = normalizeInput({
              dep: dep || undefined,
              arr: arr || undefined,
              flightNo: (!dep && !arr) ? input.flight_or_route : input.flight_no,
            });
            return { ok: true, action, data: norm };
          }

          if (action === 'select_alternates') {
            const depIcao = assertValidIcao(dep, 'departure_icao');
            const arrIcao = assertValidIcao(arr, 'arrival_icao');
            const alt = await selectEnrouteAlternates(depIcao, arrIcao, {
              routeWaypoints: Array.isArray(input.waypoints) ? input.waypoints : [],
            });
            return { ok: true, action, data: alt };
          }

          if (action === 'prepare_briefing') {
            const depIcao = assertValidIcao(dep, 'departure_icao');
            const arrIcao = assertValidIcao(arr, 'arrival_icao');
            const briefing = await prepareBriefing({
              dep: depIcao,
              arr: arrIcao,
              flightNo: input.flight_no || undefined,
              includeWindyMaps: false,
            });
            const pi = sanitizeUntrustedText(briefing.markdown || '');
            return {
              ok: true,
              action,
              data: briefing,
              ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
            };
          }

          throw new Error(`Unsupported action: ${action}`);
        });
      },
    },
  ];
}
