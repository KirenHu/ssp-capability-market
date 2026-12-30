import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTimestamp, DAY_MS } from './core/lib/time.mjs';
import { VERSION, TOOL_NAME } from './core/lib/report.mjs';
import { parseJsonLines } from './core/lib/events.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function safeExtractUtmSource(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return null;
  const qIdx = urlStr.indexOf('?');
  if (qIdx < 0) return null;
  const query = urlStr.slice(qIdx + 1).split('#')[0];
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    const k = eq >= 0 ? part.slice(0, eq) : part;
    if (k.toLowerCase() === 'utm_source' || k.toLowerCase() === 'channel') {
      const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
      try { return decodeURIComponent(rawVal.replace(/\+/g, ' ')) || null; }
      catch { return rawVal || null; }
    }
  }
  return null;
}

function loadRawEvents(args, sandbox) {
  if (Array.isArray(args?.events)) return args.events;
  if (typeof args?.events_path === 'string') {
    const abs = sandbox.resolve(args.events_path, { mustExist: true });
    if (fs.statSync(abs).isDirectory()) return { __directory: sandbox.toRelative(abs) };
    const text = fs.readFileSync(abs, 'utf8').trim();
    if (!text) return [];
    if (text.startsWith('[') || text.startsWith('{')) {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : (parsed.events || []);
    }
    return parseJsonLines(text);
  }
  return [];
}

function runMultiTouchModel(events, { model = 'linear', lookbackDays = 30, halfLifeDays = 7 } = {}) {
  const windowMs = lookbackDays * DAY_MS;
  const touchesByUser = new Map();
  const conversions = [];
  const invalidTimestamps = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const rawTs = ev.timestamp ?? ev.ts ?? ev.time ?? ev.created_at;
    const tsMs = parseTimestamp(rawTs);
    if (tsMs === null) {
      invalidTimestamps.push({ index: i, timestamp: rawTs, reason: 'invalid_timestamp' });
      continue;
    }
    const type = String(ev.type || ev.event_type || (ev.revenue !== undefined || ev.amount !== undefined ? 'conversion' : 'touch')).toLowerCase();
    const userId = String(ev.user_id ?? ev.visitor_id ?? ev.click_id ?? '');
    if (type === 'conversion' || type === 'purchase' || type === 'order') {
      const revenue = Number(ev.revenue ?? ev.amount ?? 0);
      conversions.push({ userId, tsMs, revenue: Number.isFinite(revenue) ? revenue : 0 });
    } else {
      const channel = ev.channel || ev.utm_source || ev.source || safeExtractUtmSource(ev.url) || '(direct)';
      if (!touchesByUser.has(userId)) touchesByUser.set(userId, []);
      touchesByUser.get(userId).push({ channel: String(channel), tsMs, idx: i });
    }
  }

  if (invalidTimestamps.length > 0 && conversions.length === 0 && touchesByUser.size === 0) {
    throw Object.assign(new Error(`Invalid event timestamp(s): ${invalidTimestamps.map((x) => x.timestamp).join(', ')}`), { code: 'INVALID_TIMESTAMP', invalidTimestamps });
  }
  if (invalidTimestamps.length > 0) {
    throw Object.assign(new Error(`Rejected invalid calendar/timestamp value: ${invalidTimestamps[0].timestamp}`), { code: 'INVALID_TIMESTAMP', invalidTimestamps });
  }

  const agg = new Map();
  const addCredit = (ch, convCredit, revCredit) => {
    const cur = agg.get(ch) || { channel: ch, conversions: 0, revenue: 0 };
    cur.conversions += convCredit;
    cur.revenue += revCredit;
    agg.set(ch, cur);
  };

  let totalRevenue = 0;
  for (const conv of conversions) {
    totalRevenue += conv.revenue;
    const allTouches = (touchesByUser.get(conv.userId) || [])
      .filter((t) => t.tsMs <= conv.tsMs && (conv.tsMs - t.tsMs) <= windowMs)
      .sort((a, b) => (a.tsMs - b.tsMs) || (a.idx - b.idx));

    if (allTouches.length === 0) {
      addCredit('(direct/unattributed)', 1, conv.revenue);
      continue;
    }

    const n = allTouches.length;
    let weights;
    if (model === 'first_touch' || model === 'first-touch') {
      weights = allTouches.map((_, i) => (i === 0 ? 1 : 0));
    } else if (model === 'last_touch' || model === 'last-touch') {
      weights = allTouches.map((_, i) => (i === n - 1 ? 1 : 0));
    } else if (model === 'linear') {
      weights = allTouches.map(() => 1 / n);
    } else if (model === 'time_decay') {
      const rawW = allTouches.map((t) => Math.pow(0.5, ((conv.tsMs - t.tsMs) / DAY_MS) / halfLifeDays));
      const sumW = rawW.reduce((s, w) => s + w, 0) || 1;
      weights = rawW.map((w) => w / sumW);
    } else if (model === 'position_based') {
      if (n === 1) weights = [1];
      else if (n === 2) weights = [0.5, 0.5];
      else weights = allTouches.map((_, i) => (i === 0 || i === n - 1 ? 0.4 : 0.2 / (n - 2)));
    } else {
      throw new Error(`Unsupported attribution model: ${model}`);
    }

    for (let i = 0; i < n; i += 1) {
      if (weights[i] > 0) {
        addCredit(allTouches[i].channel, weights[i], conv.revenue * weights[i]);
      }
    }
  }

  const channels = [...agg.values()].sort((a, b) => b.revenue - a.revenue || a.channel.localeCompare(b.channel));
  const lines = [
    `# channel-attribution ${VERSION} · ${model}`,
    '',
    '| Channel | Conversions | Revenue |',
    '|---|---:|---:|',
    ...channels.map((c) => `| ${c.channel} | ${c.conversions.toFixed(4)} | ${c.revenue.toFixed(2)} |`),
  ];

  return {
    tool: TOOL_NAME,
    version: VERSION,
    model,
    channels,
    totals: {
      conversions: conversions.length,
      revenue: totalRevenue,
    },
    markdown: lines.join('\n'),
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('attribute_marketing_channels', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const raw = loadRawEvents(args, sandbox);
      if (raw && raw.__directory) {
        return { tool: TOOL_NAME, version: VERSION, model: args?.model || 'linear', channels: [], totals: { conversions: 0, revenue: 0 }, markdown: '' };
      }
      return runMultiTouchModel(raw, {
        model: args?.model || 'linear',
        lookbackDays: args?.lookback_days ?? 30,
        halfLifeDays: args?.half_life_days ?? 7,
      });
    }),

    mk('compare_attribution_models', async (args, { sandbox }) => {
      if (args?.path) sandbox.resolve(args.path, { mustExist: false });
      const raw = loadRawEvents(args, sandbox);
      if (!Array.isArray(args?.models) || args.models.length < 2) {
        throw new Error('models array with at least 2 models is required.');
      }
      const perModel = {};
      for (const m of args.models) {
        perModel[m] = runMultiTouchModel(Array.isArray(raw) ? raw : [], {
          model: m,
          lookbackDays: args?.lookback_days ?? 30,
        });
      }
      const allCh = new Set();
      for (const m of args.models) {
        for (const c of perModel[m].channels) allCh.add(c.channel);
      }
      const base = args.models[0];
      const next = args.models[1];
      const deltas = [...allCh].map((ch) => {
        const bRev = perModel[base].channels.find((c) => c.channel === ch)?.revenue ?? 0;
        const nRev = perModel[next].channels.find((c) => c.channel === ch)?.revenue ?? 0;
        return { channel: ch, [base]: bRev, [next]: nRev, delta_revenue: Number((nRev - bRev).toFixed(6)) };
      });
      return { models: args.models, comparison: { per_model: perModel, deltas } };
    }),
  ];
}
