/**
 * Dokploy PaaS deployment & health client.
 *
 * Dokploy's REST API answers everything about an application except one thing:
 * its container logs. This plugin exposes the parts that actually help an agent
 * — what is deployed, what the last deployment did, and a guarded way to
 * trigger a new one — as a single `dokploy` tool rather than 604 generated
 * endpoints, so the tool list stays legible and the model does not have to
 * choose between `application.one` and `application.byId`.
 *
 * Credentials are injected per call or via DOKPLOY_URL / DOKPLOY_API_KEY env vars and never written to disk or logs.
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { connect } from 'node:tls';

export const name = 'dokploy';

const TIMEOUT_MS = 15_000;


const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

/** Same guard the other settings plugins use: refuse cross-origin and non-JSON writes. */
const sameOriginJson = (req) => {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (host && origin) {
    try {
      if (new URL(origin).host !== host) return 'origin';
    } catch {
      return 'origin';
    }
  }
  return /^application\/json\b/i.test(String(req.headers['content-type'] ?? '')) ? undefined : 'content-type';
};

/** Diagnostics: the client half cannot report a boot failure any other way. */

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

export function redactDokploySecret(text, secret) {
  const s = String(text ?? '');
  if (!secret) return s;
  return s.split(secret).join('[REDACTED]');
}

export function validateDokployUrl(raw) {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!v) throw Object.assign(new Error('Dokploy URL is required'), { code: 'E_INVALID_URL' });
  let u;
  try { u = new URL(v); } catch { throw Object.assign(new Error(`Invalid Dokploy URL: ${v}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) Dokploy URL scheme: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return v;
}

export function appendDiagLog(logAbsPath, event, detail = '', secret = '') {
  if (!logAbsPath) return;
  try {
    mkdirSync(dirname(logAbsPath), { recursive: true });
    const safeDetail = redactDokploySecret(detail, secret);
    appendFileSync(logAbsPath, `${JSON.stringify({ at: new Date().toISOString(), event, ...(safeDetail ? { detail: safeDetail } : {}) })}\n`);
  } catch { /* optional */ }
}

const configured = (creds) => Boolean(creds.url && creds.apiKey);

/** One request against the instance. Errors carry the status so the tool can explain it. */
export async function api(creds, endpoint, { method = 'GET', query, body, maxRetries = 2 } = {}) {
  if (!configured(creds)) {
    throw Object.assign(new Error('Dokploy is not configured: no URL or API key'), { code: 'DOKPLOY_NOT_CONFIGURED' });
  }
  const baseUrl = validateDokployUrl(creds.url);
  const url = new URL(`${baseUrl}/api/${endpoint.replace(/^\/+/, '')}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(url, {
        method,
        headers: {
          'x-api-key': creds.apiKey,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS / 1000}s` : redactDokploySecret(err?.message ?? String(err), creds.apiKey);
      throw Object.assign(new Error(`cannot reach ${baseUrl}: ${reason}`), { code: 'DOKPLOY_UNREACHABLE' });
    }
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const hinted = Number(res.headers.get('retry-after')) * 1000;
      const delay = Number.isFinite(hinted) && hinted > 0 ? Math.min(hinted, 200) : attempt * 50;
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    break;
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON 5xx HTML body */
  }
  if (!res.ok) {
    const rawDetail = json?.message ?? text.slice(0, 200) ?? '';
    const detail = redactDokploySecret(rawDetail, creds.apiKey);
    const hint = res.status === 401 || res.status === 403
      ? ' — the API key is wrong, revoked, or the role lacks this permission'
      : '';
    throw Object.assign(new Error(`${endpoint} answered ${res.status}${detail ? `: ${detail}` : ''}${hint}`), {
      code: 'DOKPLOY_HTTP',
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  return json;
}

/** project.all nests applications inside environments; flatten to one list. */
export function flattenApps(projects) {
  const apps = [];
  for (const project of Array.isArray(projects) ? projects : []) {
    for (const environment of project?.environments ?? []) {
      for (const app of environment?.applications ?? []) {
        apps.push({
          id: app?.applicationId ?? app?.id ?? '',
          name: app?.name ?? app?.appName ?? '(unnamed)',
          appName: app?.appName ?? '',
          project: project?.name ?? '',
          environment: environment?.name ?? '',
          status: app?.applicationStatus ?? app?.status ?? '',
          kind: 'application',
        });
      }
      for (const compose of environment?.compose ?? []) {
        apps.push({
          id: compose?.composeId ?? compose?.id ?? '',
          name: compose?.name ?? '(compose)',
          appName: compose?.appName ?? '',
          project: project?.name ?? '',
          environment: environment?.name ?? '',
          status: compose?.composeStatus ?? compose?.status ?? '',
          kind: 'compose',
        });
      }
    }
  }
  return apps;
}

/** Accept an id, a name, or an appName. Ambiguity is an error, never a guess. */
export function pickApp(apps, wanted) {
  const needle = String(wanted ?? '').trim();
  if (!needle) return null;
  const exact = apps.filter((app) => app.id === needle);
  if (exact.length === 1) return exact[0];
  const lower = needle.toLowerCase();
  const named = apps.filter((app) => app.name.toLowerCase() === lower || app.appName.toLowerCase() === lower);
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    // Names repeat across projects, so name alone would not tell them apart.
    const which = named.map((a) => `${a.name} (${a.project} / ${a.environment}, id ${a.id})`).join('; ');
    throw Object.assign(new Error(`"${needle}" matches ${named.length} applications — pass the id: ${which}`), {
      code: 'DOKPLOY_AMBIGUOUS',
    });
  }
  const partial = apps.filter((app) => `${app.name} ${app.appName}`.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  return null;
}

/**
 * Resolve a deployment by id. Listings deliberately shorten ids to 12 chars, so
 * an exact-only lookup would reject the very ids this tool prints.
 */
export function findDeployment(list, wanted) {
  const idOf = (d) => String(d?.deploymentId ?? d?.id ?? '');
  const needle = String(wanted ?? '').trim();
  if (!needle) return list[0] ?? null;
  const exact = list.find((d) => idOf(d) === needle);
  if (exact) return exact;
  const prefixed = list.filter((d) => idOf(d).startsWith(needle));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) {
    throw Object.assign(new Error(`"${needle}" matches ${prefixed.length} deployments — pass more characters`), {
      code: 'DOKPLOY_AMBIGUOUS',
    });
  }
  return null;
}

/** Applications and compose services record deployments in different tables. */
async function listDeployments(creds, target) {
  const compose = target.kind === 'compose';
  const data = await api(creds, compose ? 'deployment.allByCompose' : 'deployment.all', {
    query: compose ? { composeId: target.id } : { applicationId: target.id },
  });
  return Array.isArray(data) ? data : [];
}

const statusWord = (deployment) => {
  const s = String(deployment?.status ?? 'unknown').toLowerCase();
  return s === 'done' ? 'done' : s;
};

const clip = (text, max) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

export function describeDeployment(deployment, index = 0) {
  const when = deployment?.createdAt ? new Date(deployment.createdAt).toISOString().replace('T', ' ').slice(0, 19) : 'unknown time';
  // `description` is the whole commit body on this instance; a status list needs
  // the title only, clipped, or one row becomes a page.
  const title = clip(deployment?.title, 64);
  const id = deployment?.deploymentId ?? deployment?.id ?? `#${index}`;
  return `${when}  ${statusWord(deployment).padEnd(7)}  ${String(id).slice(0, 12)}  ${title}`.trimEnd();
}

/* ------------------------------------------------------------------ health */

const HEALTH_STATE = null;
const PROBE_TIMEOUT_MS = 10_000;

/** Bounded concurrency: 140 domains at once would look like an attack from this IP. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
  });
  await Promise.all(workers);
  return out;
}

/** Newest first, without trusting the API's ordering. */
const byNewest = (list) =>
  (Array.isArray(list) ? list.slice() : []).sort((a, b) => String(b?.createdAt ?? '').localeCompare(String(a?.createdAt ?? '')));

const isDone = (deployment) => String(deployment?.status ?? '').toLowerCase() === 'done';

/**
 * A failed deploy only matters if it came after the build that is actually
 * running. One stack sat on a three-month-old build this way: every deploy
 * failed, the site stayed up, and nothing reported it.
 */
export function staleBuild(deployments) {
  const list = byNewest(deployments);
  if (!list.length) return { reason: 'no deployments recorded', failingSince: null, lastOkAt: null, allFailed: true };
  const newest = list[0];
  if (isDone(newest)) return null;
  const lastOk = list.find(isDone) ?? null;
  return {
    reason: `newest deploy ${statusWord(newest)} (${(newest?.createdAt ?? '').slice(0, 10) || 'undated'})`,
    failingSince: newest?.createdAt ?? null,
    lastOkAt: lastOk?.createdAt ?? null,
    allFailed: !lastOk,
  };
}

/**
 * HTTP codes that are not faults: a login wall or a route-less API root still
 * proves the app answers. Only 5xx, connection failures and DNS stop being ok.
 */
export function classifyProbe(code) {
  if (code === 'ERR') return 'down';
  const n = Number(code);
  if (Number.isFinite(n) && n >= 200 && n < 400) return 'ok';
  if (n === 401 || n === 403) return 'gated';
  if (n === 404 || n === 405) return 'answered';
  if (n >= 500) return 'down';
  return 'answered';
}

const DNS_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA']);

/** One GET per domain, body discarded: enough to tell "serving" from "not". */
async function probeHost(host, scheme = 'https') {
  const started = Date.now();
  try {
    const res = await fetch(`${scheme}://${host}/`, { redirect: 'follow', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => {});
    return { host, scheme, code: res.status, ms: Date.now() - started, cls: classifyProbe(res.status) };
  } catch (err) {
    const code = err?.cause?.code ?? err?.code ?? err?.name ?? 'ERROR';
    const cls = DNS_ERRORS.has(code) ? 'dns' : 'down';
    return { host, scheme, code: 'ERR', ms: Date.now() - started, cls, error: String(code).slice(0, 40) };
  }
}

/** Certificate expiry straight off the handshake — no openssl dependency. */
function certDays(host) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    let socket;
    try {
      socket = connect({ host, port: 443, servername: host, timeout: 8000 }, () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        if (!cert?.valid_to) return done({ host, days: null, error: 'no certificate' });
        done({
          host,
          days: Math.round((new Date(cert.valid_to).getTime() - Date.now()) / 86400000),
          issuer: cert.issuer?.O ?? '',
        });
      });
    } catch (err) {
      return done({ host, days: null, error: String(err?.code ?? err?.message ?? 'error').slice(0, 40) });
    }
    socket.on('error', (err) => done({ host, days: null, error: String(err?.code ?? err?.message ?? 'error').slice(0, 40) }));
    socket.on('timeout', () => {
      socket.destroy();
      done({ host, days: null, error: 'timeout' });
    });
  });
}

const CERT_WARN_DAYS = 21;

/** Turn one app's raw state into faults (act) and warnings (know about). */
export function evaluateApp(app, deployments, probes = [], certs = []) {
  const label = `${app.name} (${app.project}/${app.environment})`;
  const faults = [];
  const warnings = [];
  // null means "could not read it", which must not be mistaken for "none".
  const stale = deployments ? staleBuild(deployments) : null;

  if (stale && !stale.allFailed) {
    faults.push({
      key: `${app.id}:deploy`,
      severity: 'fault',
      app: label,
      text: `deploy failing since ${(stale.failingSince ?? '').slice(0, 10) || 'unknown'} — running the ${(stale.lastOkAt ?? '').slice(0, 10) || 'last good'} build`,
    });
  } else if (stale) {
    warnings.push({ key: `${app.id}:deploy`, severity: 'warning', app: label, text: `${stale.reason} and no successful build on record` });
  }

  for (const probe of probes) {
    if (probe.cls === 'down') {
      faults.push({
        key: `probe:${probe.host}`,
        severity: 'fault',
        app: label,
        text:
          probe.error === 'ERR_TLS_CERT_ALTNAME_INVALID'
            ? `${probe.host}: certificate does not cover this hostname`
            : `${probe.host} not answering (${probe.error ?? probe.code})`,
      });
    } else if (probe.cls === 'dns') {
      warnings.push({
        key: `dns:${probe.host}`,
        severity: 'warning',
        app: label,
        text: `${probe.host} has no DNS record — configured in Dokploy but nothing points here`,
      });
    }
  }

  for (const cert of certs) {
    if (cert.days === null) {
      faults.push({ key: `cert:${cert.host}`, severity: 'fault', app: label, text: `${cert.host} certificate unreadable (${cert.error})` });
    } else if (cert.days <= CERT_WARN_DAYS) {
      faults.push({
        key: `cert:${cert.host}`,
        severity: 'fault',
        app: label,
        text: `${cert.host} certificate expires in ${cert.days}d`,
      });
    }
  }

  // Dokploy flags some stacks `error` while their last deploy succeeded and they
  // serve fine. Reporting that as a fault would train us to ignore errors.
  const answered = probes.length > 0 && probes.every((p) => p.cls === 'ok' || p.cls === 'gated' || p.cls === 'answered');
  if (String(app.status).toLowerCase() === 'error' && !stale && answered) {
    warnings.push({
      key: `${app.id}:status`,
      severity: 'warning',
      app: label,
      text: 'Dokploy reports error, but the last deploy succeeded and the site answers',
    });
  }

  return { faults, warnings };
}

/** Compare two snapshots by fault key, so a recurring problem is reported once. */
export function diffHealth(previous, faults) {
  if (!previous || !Array.isArray(previous.faults)) return { baseline: true, added: [], resolved: [] };
  const before = new Map(previous.faults.map((f) => [f.key, f]));
  const now = new Map(faults.map((f) => [f.key, f]));
  return {
    baseline: false,
    added: faults.filter((f) => !before.has(f.key)),
    resolved: (previous.faults ?? []).filter((f) => !now.has(f.key)),
  };
}

/* ------------------------------------------------------------------ alerts */

/**
 * Turn a health diff into notifications. The plugin owns no queue: delivery
 * belongs to an optional host service named `notify`. Keeping a second queue
 * here would make a monitor's findings depend on whether some tab happened to
 * be open at the time.
 */
export function alertItems(diff) {
  const items = [];
  for (const fault of Array.isArray(diff?.added) ? diff.added : []) {
    items.push({
      title: `Dokploy: ${fault.app || 'fleet'} problem`,
      body: fault.text,
      level: 'error',
      key: `dokploy:fault:${fault.key}`,
      source: 'dokploy',
    });
  }
  for (const fault of Array.isArray(diff?.resolved) ? diff.resolved : []) {
    items.push({
      title: `Dokploy: ${fault.app || 'fleet'} resolved`,
      body: fault.text,
      level: 'success',
      key: `dokploy:ok:${fault.key}`,
      source: 'dokploy',
    });
  }
  return items;
}

const readHealthState = () => {
  try {
    return JSON.parse(readFileSync(HEALTH_STATE, 'utf8'));
  } catch {
    return null;
  }
};

const writeHealthState = (snapshot) => {
  try {
    mkdirSync(dirname(HEALTH_STATE), { recursive: true });
    writeFileSync(HEALTH_STATE, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* the report still stands without its baseline */
  }
};


export { listDeployments };
