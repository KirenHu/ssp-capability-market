#!/usr/bin/env node
/**
 * Stage 1 (0 LLM tokens): Harvest current DSH official + community registries + npm search,
 * deduplicate by canonical ID, and diff against `state/registry_state.jsonl.gz` into 4 buckets:
 *   - unchanged_skipped        (0 downloads, 0 audit, 0 tokens)
 *   - whitelist_version_bumps  (RETAINED upstream ID has newer version)
 *   - former_elim_recheck      (ELIMINATED ID with newer version AND recheck_eligible === true)
 *   - brand_new                (ID not present in baseline state)
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_STATE_PATH = path.join(REPO_ROOT, 'state', 'registry_state.jsonl.gz');

function printHelp() {
  console.log(`Usage:
  node pipeline/01_harvest_and_diff.mjs [options]

Options:
  --state <path>        Baseline registry state (.jsonl.gz or .jsonl)
                        Default: <repo>/state/registry_state.jsonl.gz
  --out <dir>           Output directory for delta_manifest.json
                        Default: <repo>/.monthly-run/<YYYY-MM>
  --fixture <path.json> Offline deterministic fixture JSON (skips all network calls)
  --sources <list>      Comma-separated subset of live sources to query
  --timeout-ms <ms>     Per-source HTTP timeout in milliseconds (default: 20000)
  -h, --help            Show this help message
`);
}

function parseArgs(argv) {
  const ym = new Date().toISOString().slice(0, 7);
  const opts = {
    state: DEFAULT_STATE_PATH,
    out: path.join(REPO_ROOT, '.monthly-run', ym),
    fixture: null,
    sources: null,
    timeoutMs: 20000,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--state') opts.state = path.resolve(argv[++i]);
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--fixture') opts.fixture = path.resolve(argv[++i]);
    else if (a === '--sources') opts.sources = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--timeout-ms') opts.timeoutMs = Math.max(1000, parseInt(argv[++i], 10) || 20000);
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Version Comparison (prevents stale-mirror false positives)
// ---------------------------------------------------------------------------
function parseSimpleSemver(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : []
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const pa = a.pre[i];
    const pb = b.pre[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) return Number(pa) > Number(pb) ? 1 : -1;
    if (na) return -1;
    if (nb) return 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

/**
 * Returns true if harvestedVersion is strictly newer than baselineVersion.
 * Empty/unknown harvestedVersion is treated as unchanged (never triggers bogus recheck).
 */
export function isNewerVersion(harvestedVersion, baselineVersion) {
  const hv = String(harvestedVersion || '').trim();
  const bv = String(baselineVersion || '').trim();
  if (!hv || hv === bv) return false;
  if (!bv) return true;
  const svH = parseSimpleSemver(hv);
  const svB = parseSimpleSemver(bv);
  if (svH && svB) {
    return compareSemver(svH, svB) > 0;
  }
  return hv !== bv;
}

// ---------------------------------------------------------------------------
// Baseline State Loader
// ---------------------------------------------------------------------------
export function loadBaselineState(statePath) {
  if (!fs.existsSync(statePath)) {
    throw new Error(`Baseline state file not found: ${statePath}`);
  }
  const buf = fs.readFileSync(statePath);
  const text = statePath.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');

  const byId = new Map();
  const byLowerId = new Map();

  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const rec = JSON.parse(t);
    if (!rec.id) continue;
    byId.set(rec.id, rec);
    byLowerId.set(rec.id.toLowerCase(), rec);
  }
  if (byId.size === 0) {
    throw new Error(`Baseline state file is empty: ${statePath}`);
  }
  return { byId, byLowerId, total: byId.size };
}

// ---------------------------------------------------------------------------
// Canonical ID Normalization & Git URL Parsing (aligned with Phase-1 census)
// ---------------------------------------------------------------------------
function isOfficialNpm(pkgName) {
  return Boolean(pkgName && String(pkgName).trim().toLowerCase().startsWith('@deepseek-ai/'));
}

function isOfficialRepo(repoLower) {
  if (!repoLower) return false;
  const owner = repoLower.split('/')[0];
  return owner === 'deepseek-ai' || owner === 'deepseek-harness';
}

function parseGitTarget(urlOrSlug) {
  if (!urlOrSlug || typeof urlOrSlug !== 'string') return null;
  const s = urlOrSlug.trim();
  if (!s) return null;

  let m = s.match(
    /github\.com[:/]([^/#?\s]+\/[^/#?\s]+?)(?:\.git)?(?:\/tree\/[^/]+\/([^#?\s]+)|#(?:path:)?([^?\s]+))?(?:[/?#]|$)/i
  );
  if (m) {
    const rawRepo = m[1].replace(/\.git$/i, '');
    const repo = rawRepo.toLowerCase();
    let sub = (m[2] || m[3] || '').replace(/^\/+|\/+$/g, '');
    if (sub && !s.includes('#path:') && !m[2] && (/^(?:main|master|HEAD|v?\d+\.\d+.*)$/i.test(sub) || /^[0-9a-f]{40}$/i.test(sub))) {
      sub = '';
    }
    return { host: 'github.com', repo, rawRepo, subdir: sub ? sub.toLowerCase() : null };
  }

  if (!s.startsWith('@') && !s.includes('://')) {
    m = s.match(/^(?:github:)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:#(?:path:)?(.+))?$/);
    if (m) {
      const rawRepo = m[1].replace(/\.git$/i, '');
      const repo = rawRepo.toLowerCase();
      let sub = (m[2] || '').replace(/^\/+|\/+$/g, '');
      if (sub && !s.includes('#path:') && (/^(?:main|master|HEAD|v?\d+\.\d+.*)$/i.test(sub) || /^[0-9a-f]{40}$/i.test(sub))) {
        sub = '';
      }
      return { host: 'github.com', repo, rawRepo, subdir: sub ? sub.toLowerCase() : null };
    }
  }
  return null;
}

function normalizeCandidate(raw, sourceTag) {
  let id = raw.id ? String(raw.id).trim() : '';
  let sourceType = raw.source_type ? String(raw.source_type).toLowerCase() : '';
  const npmPkg = raw.npm_package || raw.npm || null;
  const ghRepo = raw.github_repo || null;

  if (!id) {
    if (npmPkg) {
      const lower = String(npmPkg).trim().toLowerCase();
      id = isOfficialNpm(lower) ? String(npmPkg).trim() : `npm:${lower}`;
    } else if (ghRepo) {
      const lower = String(ghRepo).trim().toLowerCase();
      id = isOfficialRepo(lower) ? lower : `gh:${lower}`;
    } else if (raw.name) {
      const n = String(raw.name).trim();
      id = isOfficialNpm(n) ? n : `npm:${n.toLowerCase()}`;
    }
  }
  if (!id) return null;

  if (!sourceType) {
    sourceType =
      isOfficialNpm(id) || isOfficialNpm(npmPkg) || isOfficialRepo(id) || isOfficialRepo(ghRepo)
        ? 'official'
        : 'community';
  }

  return {
    id,
    source_type: sourceType,
    name: raw.name || (id.includes(':') ? id.slice(id.indexOf(':') + 1) : id),
    version: raw.version ? String(raw.version).trim() : '',
    npm_package: npmPkg || (id.startsWith('npm:') ? id.slice(4) : isOfficialNpm(id) ? id : null),
    github_repo: ghRepo || (id.startsWith('gh:') ? id.slice(3) : null),
    tarball_url: raw.tarball_url || raw.tarball || null,
    install_target:
      raw.install_target ||
      raw.local_dir ||
      raw.local_tgz ||
      (npmPkg ? `${npmPkg}${raw.version ? `@${raw.version}` : ''}` : null) ||
      (id.startsWith('npm:') ? `${id.slice(4)}${raw.version ? `@${raw.version}` : ''}` : null) ||
      (id.startsWith('gh:') ? `https://github.com/${id.slice(3).replace('#', '/tree/HEAD/')}` : null),
    license: raw.license ?? null,
    description: raw.description || '',
    keywords: Array.isArray(raw.keywords) ? raw.keywords : [],
    os: Array.isArray(raw.os) ? raw.os : null,
    cpu: Array.isArray(raw.cpu) ? raw.cpu : null,
    dependencies: raw.dependencies || null,
    peerDependencies: raw.peerDependencies || null,
    dependencies_licenses: raw.dependencies_licenses || null,
    bin: raw.bin || null,
    dsh_client_ui: Boolean(raw.dsh_client_ui || raw.has_dsh_client),
    host_coupled: Boolean(raw.host_coupled),
    platform_base: Boolean(raw.platform_base),
    prompt_only: Boolean(raw.prompt_only),
    executable_code_loc: typeof raw.executable_code_loc === 'number' ? raw.executable_code_loc : null,
    system_binaries: Array.isArray(raw.system_binaries) ? raw.system_binaries : [],
    status: raw.status || 'ok',
    deprecated: raw.deprecated || null,
    host_test_status: raw.host_test_status || null,
    unpacked_size: typeof raw.unpacked_size === 'number' ? raw.unpacked_size : null,
    file_count: typeof raw.file_count === 'number' ? raw.file_count : null,
    tarball_empty: Boolean(raw.tarball_empty),
    local_dir: raw.local_dir || null,
    local_tgz: raw.local_tgz || null,
    sources: new Set(Array.isArray(raw.sources) ? raw.sources : [sourceTag])
  };
}

function mergeCandidate(map, cand) {
  if (!cand) return;
  const existing = map.get(cand.id);
  if (!existing) {
    map.set(cand.id, cand);
    return;
  }
  for (const s of cand.sources) existing.sources.add(s);
  if (isNewerVersion(cand.version, existing.version)) {
    existing.version = cand.version;
    if (cand.tarball_url) existing.tarball_url = cand.tarball_url;
    if (cand.install_target) existing.install_target = cand.install_target;
  }
  if (!existing.license && cand.license) existing.license = cand.license;
  if (!existing.description && cand.description) existing.description = cand.description;
  if (!existing.npm_package && cand.npm_package) existing.npm_package = cand.npm_package;
  if (!existing.github_repo && cand.github_repo) existing.github_repo = cand.github_repo;
  if (!existing.tarball_url && cand.tarball_url) existing.tarball_url = cand.tarball_url;
  if (!existing.os && cand.os) existing.os = cand.os;
  if (!existing.host_test_status && cand.host_test_status) existing.host_test_status = cand.host_test_status;
  if (cand.dsh_client_ui) existing.dsh_client_ui = true;
  if (cand.host_coupled) existing.host_coupled = true;
  if (cand.platform_base) existing.platform_base = true;
  if (cand.prompt_only) existing.prompt_only = true;
  if (cand.keywords?.length) {
    const mergedKw = new Set([...(existing.keywords || []), ...cand.keywords]);
    existing.keywords = Array.from(mergedKw);
  }
}

// ---------------------------------------------------------------------------
// Real Live Registry Harvesters (exact endpoints from Phase-1 census/official)
// ---------------------------------------------------------------------------
async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'ssp-capability-market-pipeline/1.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

const LIVE_HARVESTERS = {
  async official_npm_org(timeoutMs) {
    const out = [];
    const orgMap = await fetchJson('https://registry.npmjs.org/-/org/deepseek-ai/package', timeoutMs);
    const searchRes = await fetchJson(
      'https://registry.npmjs.org/-/v1/search?text=@deepseek-ai/&size=250',
      timeoutMs
    ).catch(() => ({ objects: [] }));
    const verByName = new Map();
    for (const obj of searchRes.objects || []) {
      if (obj?.package?.name) verByName.set(obj.package.name, obj.package);
    }
    for (const pkgName of Object.keys(orgMap || {})) {
      const meta = verByName.get(pkgName);
      out.push(
        normalizeCandidate(
          {
            id: pkgName,
            source_type: 'official',
            name: pkgName,
            npm_package: pkgName,
            version: meta?.version || '',
            description: meta?.description || ''
          },
          'official_npm_org'
        )
      );
    }
    return out;
  },

  async official_github_org(timeoutMs) {
    const out = [];
    const repos = await fetchJson('https://api.github.com/orgs/deepseek-ai/repos?per_page=100', timeoutMs);
    for (const r of Array.isArray(repos) ? repos : []) {
      if (!r?.full_name) continue;
      out.push(
        normalizeCandidate(
          {
            id: r.full_name.toLowerCase(),
            source_type: 'official',
            name: r.name,
            github_repo: r.full_name.toLowerCase(),
            version: r.pushed_at || '',
            license: r.license?.spdx_id || null,
            description: r.description || ''
          },
          'official_github_org'
        )
      );
    }
    return out;
  },

  async dsh_plugin_shop_catalog(timeoutMs) {
    const out = [];
    const pkgMeta = await fetchJson('https://registry.npmjs.org/dsh-plugin-shop-catalog/latest', timeoutMs);
    const ver = pkgMeta?.version;
    const sha = pkgMeta?.catalogShas?.plugins;
    if (!ver || !sha) {
      throw new Error('dsh-plugin-shop-catalog missing version or catalogShas.plugins');
    }
    const data = await fetchJson(
      `https://cdn.jsdelivr.net/npm/dsh-plugin-shop-catalog@${ver}/v1/plugins.${sha}.json`,
      timeoutMs
    );
    for (const p of data.plugins || []) {
      if (p.source === 'npm' && p.name) {
        const official = isOfficialNpm(p.name);
        out.push(
          normalizeCandidate(
            {
              id: official ? p.name : `npm:${p.name.trim().toLowerCase()}`,
              source_type: official ? 'official' : 'community',
              name: p.name,
              npm_package: p.name,
              version: p.version || '',
              license: p.license || null,
              tarball_url: p.tarball || null,
              description: p.catalog?.summary?.en || p.catalog?.summary?.zh || '',
              peerDependencies: p.peers || null,
              unpacked_size: p.unpackedSize ?? null
            },
            'dsh_plugin_shop_catalog'
          )
        );
      } else if (p.source === 'github') {
        const gt = parseGitTarget(p.repo || p.repository);
        if (!gt) continue;
        const sub = p.subdir ? p.subdir.replace(/^\/+|\/+$/g, '').toLowerCase() : gt.subdir;
        const official = isOfficialRepo(gt.repo);
        const ghId = sub ? `${gt.repo}#${sub}` : gt.repo;
        out.push(
          normalizeCandidate(
            {
              id: official ? ghId : `gh:${ghId}`,
              source_type: official ? 'official' : 'community',
              name: p.name || gt.repo.split('/')[1],
              github_repo: ghId,
              version: p.version || '',
              license: p.license || null,
              tarball_url: p.tarball || null,
              description: p.catalog?.summary?.en || p.catalog?.summary?.zh || ''
            },
            'dsh_plugin_shop_catalog'
          )
        );
      }
    }
    return out;
  },

  async awesome_dsh_plugin(timeoutMs) {
    const out = [];
    let data;
    try {
      data = await fetchJson('https://awesome-dsh-plugin.com/plugins.json', timeoutMs);
    } catch {
      data = await fetchJson('https://dshmarket.com/index.json', timeoutMs);
    }
    for (const p of data.plugins || []) {
      const npmName = p.npm || null;
      const gt = parseGitTarget(p.url) || (p.owner && p.name ? parseGitTarget(`${p.owner}/${p.name.split('#')[0]}`) : null);
      if (npmName) {
        const official = isOfficialNpm(npmName);
        out.push(
          normalizeCandidate(
            {
              id: official ? npmName : `npm:${npmName.trim().toLowerCase()}`,
              source_type: official ? 'official' : 'community',
              name: npmName,
              npm_package: npmName,
              github_repo: gt?.repo || null,
              version: p.version || p.versions?.[0]?.version || '',
              tarball_url: p.tarball || null,
              description: p.description?.en || p.description?.zh || (typeof p.description === 'string' ? p.description : '')
            },
            'awesome_dsh_plugin'
          )
        );
      } else if (gt) {
        const official = isOfficialRepo(gt.repo);
        const ghId = gt.subdir ? `${gt.repo}#${gt.subdir}` : gt.repo;
        out.push(
          normalizeCandidate(
            {
              id: official ? ghId : `gh:${ghId}`,
              source_type: official ? 'official' : 'community',
              name: p.name || gt.repo.split('/')[1],
              github_repo: ghId,
              version: p.version || '',
              description: p.description?.en || p.description?.zh || ''
            },
            'awesome_dsh_plugin'
          )
        );
      }
    }
    return out;
  },

  async dsh_plugin_org_api(timeoutMs) {
    const out = [];
    const items = await fetchJson('https://api.dsh-plugin.org/plugins.en.json', timeoutMs);
    for (const p of Array.isArray(items) ? items : []) {
      const npmPkg = p.r?.npmPackage ? String(p.r.npmPackage).trim() : null;
      const gt = parseGitTarget(p.r?.repo);
      if (npmPkg) {
        const official = isOfficialNpm(npmPkg);
        out.push(
          normalizeCandidate(
            {
              id: official ? npmPkg : `npm:${npmPkg.toLowerCase()}`,
              source_type: official ? 'official' : 'community',
              name: npmPkg,
              npm_package: npmPkg,
              github_repo: gt?.repo || null,
              version: p.vr ? String(p.vr).replace(/^v/, '') : '',
              description: p.d || ''
            },
            'dsh_plugin_org_api'
          )
        );
      } else if (gt) {
        const official = isOfficialRepo(gt.repo);
        out.push(
          normalizeCandidate(
            {
              id: official ? gt.repo : `gh:${gt.repo}`,
              source_type: official ? 'official' : 'community',
              name: p.s || gt.repo.split('/')[1],
              github_repo: gt.repo,
              version: p.vr ? String(p.vr).replace(/^v/, '') : '',
              description: p.d || ''
            },
            'dsh_plugin_org_api'
          )
        );
      }
    }
    return out;
  },

  async deepseekbase_market(timeoutMs) {
    const out = [];
    const data = await fetchJson('https://deepseekbase.com/market/index.json', timeoutMs);
    for (const row of data.items || []) {
      const target = String(row[0] || '').trim();
      if (!target) continue;
      if (target.startsWith('@') || !target.includes('/')) {
        const official = isOfficialNpm(target);
        out.push(
          normalizeCandidate(
            {
              id: official ? target : `npm:${target.toLowerCase()}`,
              source_type: official ? 'official' : 'community',
              name: target,
              npm_package: target,
              host_test_status: row[4] ? String(row[4]) : null
            },
            'deepseekbase_market'
          )
        );
      } else {
        const gt = parseGitTarget(target);
        if (!gt) continue;
        const official = isOfficialRepo(gt.repo);
        out.push(
          normalizeCandidate(
            {
              id: official ? gt.repo : `gh:${gt.repo}`,
              source_type: official ? 'official' : 'community',
              name: gt.repo.split('/')[1],
              github_repo: gt.repo,
              host_test_status: row[4] ? String(row[4]) : null
            },
            'deepseekbase_market'
          )
        );
      }
    }
    return out;
  },

  async dshopen_index(timeoutMs) {
    const out = [];
    const data = await fetchJson('https://dshopen.org/index.json', timeoutMs);
    for (const p of data.plugins || []) {
      const spec = p.versions?.[0]?.install?.spec || p.name || '';
      if (!spec) continue;
      if (spec.startsWith('github:')) {
        const gt = parseGitTarget(spec);
        if (!gt) continue;
        const official = isOfficialRepo(gt.repo);
        out.push(
          normalizeCandidate(
            {
              id: official ? gt.repo : `gh:${gt.repo}`,
              source_type: official ? 'official' : 'community',
              name: p.name || gt.repo.split('/')[1],
              github_repo: gt.repo,
              version: p.versions?.[0]?.version || ''
            },
            'dshopen_index'
          )
        );
      } else {
        const m = /^(@[^/\s@]+\/[^@\s]+|[^@/:\s]+)(?:@(.+))?$/.exec(spec);
        if (!m) continue;
        const official = isOfficialNpm(m[1]);
        out.push(
          normalizeCandidate(
            {
              id: official ? m[1] : `npm:${m[1].toLowerCase()}`,
              source_type: official ? 'official' : 'community',
              name: m[1],
              npm_package: m[1],
              version: m[2] || p.versions?.[0]?.version || ''
            },
            'dshopen_index'
          )
        );
      }
    }
    return out;
  },

  async npm_search_dsh(timeoutMs) {
    const queries = ['keywords:dsh-plugin', 'dsh-plugin', 'deepseek-harness'];
    const out = [];
    for (const q of queries) {
      const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=250`;
      const data = await fetchJson(url, timeoutMs);
      for (const obj of data.objects || []) {
        const pkg = obj?.package;
        if (!pkg?.name) continue;
        const official = isOfficialNpm(pkg.name);
        out.push(
          normalizeCandidate(
            {
              id: official ? pkg.name : `npm:${pkg.name.trim().toLowerCase()}`,
              source_type: official ? 'official' : 'community',
              name: pkg.name,
              npm_package: pkg.name,
              version: pkg.version || '',
              description: pkg.description || '',
              keywords: pkg.keywords || []
            },
            'npm_search_dsh'
          )
        );
      }
    }
    return out;
  }
};

// ---------------------------------------------------------------------------
// Diff Engine
// ---------------------------------------------------------------------------
function serializeCandidate(cand) {
  return {
    ...cand,
    sources: Array.from(cand.sources).sort()
  };
}

export async function runHarvestAndDiff(opts) {
  const baseline = loadBaselineState(opts.state);
  const harvestedMap = new Map();
  const sourcesReport = [];
  let mode = 'live';

  if (opts.fixture) {
    mode = 'fixture';
    if (!fs.existsSync(opts.fixture)) {
      throw new Error(`Fixture file not found: ${opts.fixture}`);
    }
    const rawFixture = JSON.parse(fs.readFileSync(opts.fixture, 'utf8'));
    const rawItems = Array.isArray(rawFixture)
      ? rawFixture
      : Array.isArray(rawFixture.items)
        ? rawFixture.items
        : Array.isArray(rawFixture.candidates)
          ? rawFixture.candidates
          : [];

    for (const rawItem of rawItems) {
      const cand = normalizeCandidate(rawItem, 'fixture');
      mergeCandidate(harvestedMap, cand);
    }
    sourcesReport.push({
      source: 'fixture',
      status: 'ok',
      fetched_count: rawItems.length,
      duration_ms: 0
    });
  } else {
    const enabledNames = opts.sources || Object.keys(LIVE_HARVESTERS);
    const tasks = enabledNames.map(async (srcName) => {
      const fn = LIVE_HARVESTERS[srcName];
      if (!fn) {
        return { source: srcName, status: 'error', fetched_count: 0, duration_ms: 0, error: 'Unknown source' };
      }
      const t0 = Date.now();
      try {
        const items = await fn(opts.timeoutMs);
        for (const cand of items) mergeCandidate(harvestedMap, cand);
        return { source: srcName, status: 'ok', fetched_count: items.length, duration_ms: Date.now() - t0 };
      } catch (err) {
        return {
          source: srcName,
          status: 'error',
          fetched_count: 0,
          duration_ms: Date.now() - t0,
          error: err.message
        };
      }
    });
    const results = await Promise.all(tasks);
    sourcesReport.push(...results);

    const okCount = results.filter((r) => r.status === 'ok').length;
    if (okCount === 0) {
      throw new Error(`All ${results.length} live registry sources failed to harvest`);
    }
  }

  // Exact 4-bucket diff
  const unchangedSkippedIds = [];
  const unchangedByReason = {
    same_or_older_version: 0,
    permanent_non_starter_bump: 0,
    already_merged_peer_bump: 0
  };
  const whitelistVersionBumps = [];
  const formerElimRecheck = [];
  const brandNew = [];

  for (const cand of harvestedMap.values()) {
    const base = baseline.byId.get(cand.id) || baseline.byLowerId.get(cand.id.toLowerCase());
    if (!base) {
      brandNew.push({
        bucket: 'brand_new',
        ...serializeCandidate(cand)
      });
      continue;
    }

    if (!isNewerVersion(cand.version, base.version)) {
      unchangedSkippedIds.push(base.id);
      unchangedByReason.same_or_older_version++;
      continue;
    }

    if (base.disposition === 'RETAINED') {
      whitelistVersionBumps.push({
        bucket: 'whitelist_version_bumps',
        ...serializeCandidate(cand),
        id: base.id,
        baseline_version: base.version,
        target_service_id: base.target_service_id
      });
    } else if (base.disposition === 'ELIMINATED' && base.recheck_eligible === true) {
      formerElimRecheck.push({
        bucket: 'former_elim_recheck',
        ...serializeCandidate(cand),
        id: base.id,
        baseline_version: base.version,
        previous_redline_code: base.redline_code
      });
    } else if (base.disposition === 'MERGED') {
      unchangedSkippedIds.push(base.id);
      unchangedByReason.already_merged_peer_bump++;
    } else {
      unchangedSkippedIds.push(base.id);
      unchangedByReason.permanent_non_starter_bump++;
    }
  }

  const harvestedUnique = harvestedMap.size;
  const deltaToFilter = whitelistVersionBumps.length + formerElimRecheck.length + brandNew.length;
  const conservationVerified = unchangedSkippedIds.length + deltaToFilter === harvestedUnique;

  if (!conservationVerified) {
    throw new Error(
      `Diff conservation broken: ${unchangedSkippedIds.length} + ${deltaToFilter} !== ${harvestedUnique}`
    );
  }

  const manifest = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    mode,
    baseline_total: baseline.total,
    sources_report: sourcesReport,
    summary: {
      harvested_unique: harvestedUnique,
      unchanged_skipped_count: unchangedSkippedIds.length,
      unchanged_skipped_by_reason: unchangedByReason,
      whitelist_version_bumps_count: whitelistVersionBumps.length,
      former_elim_recheck_count: formerElimRecheck.length,
      brand_new_count: brandNew.length,
      delta_to_filter_count: deltaToFilter,
      conservation_verified: conservationVerified
    },
    unchanged_skipped_ids: unchangedSkippedIds,
    whitelist_version_bumps: whitelistVersionBumps,
    former_elim_recheck: formerElimRecheck,
    brand_new: brandNew
  };

  fs.mkdirSync(opts.out, { recursive: true });
  const outPath = path.join(opts.out, 'delta_manifest.json');
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { outPath, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const cliOpts = parseArgs(process.argv.slice(2));
  if (cliOpts.help) {
    printHelp();
    process.exit(0);
  }
  runHarvestAndDiff(cliOpts)
    .then(({ outPath, manifest }) => {
      console.log(
        JSON.stringify({
          stage: '01_harvest_and_diff',
          out_path: path.relative(REPO_ROOT, outPath) || outPath,
          mode: manifest.mode,
          summary: manifest.summary
        })
      );
    })
    .catch((err) => {
      console.error(`[01_harvest_and_diff] ERROR: ${err.message}`);
      process.exit(2);
    });
}
