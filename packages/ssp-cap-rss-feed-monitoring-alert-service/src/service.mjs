import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { RssConfigStore } from './core/src/config-store.mjs';
import { RssStateStore } from './core/src/state-store.mjs';
import { FeedFetcher } from './core/src/feed-fetcher.mjs';
import { generateGuid, passesKeywordFilter } from './core/src/monitor.mjs';
import { EmailNotifier } from './core/src/email-notifier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const _vreq = createRequire(new URL('../vendor/_anchor.cjs', import.meta.url));
const nodemailer = _vreq('nodemailer');
const Parser = _vreq('rss-parser');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^f[cd]/i.test(h) || /^fe80:/i.test(h)) return true;
  return false;
}

export function validateFeedUrl(rawUrl, allowPrivateUrls = false) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch {
    const err = new Error(`Invalid feed URL: ${rawUrl}`);
    err.code = 'E_INVALID_URL';
    throw err;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const err = new Error(`SSRF blocked non-HTTP(S) feed URL: ${rawUrl}`);
    err.code = 'E_SSRF_BLOCKED';
    throw err;
  }
  const h = u.hostname.toLowerCase();
  if (h === '169.254.169.254') {
    const err = new Error('SSRF blocked cloud metadata address');
    err.code = 'E_SSRF_BLOCKED';
    throw err;
  }
  if (!allowPrivateUrls && isPrivateHost(h)) {
    const err = new Error(`SSRF blocked private/loopback feed host '${h}' (set allow_private_urls: true only for controlled local feeds)`);
    err.code = 'E_SSRF_BLOCKED';
    throw err;
  }
  return u.toString();
}

async function fetchAndParseSafeXml(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    const err = new Error(`RSS fetch failed with HTTP ${res.status}`);
    err.code = `http-${res.status}`;
    throw err;
  }
  const xml = await res.text();
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) {
    const err = new Error('Rejected XML feed containing DOCTYPE/ENTITY declaration (XXE guard)');
    err.code = 'E_XML_XXE_BLOCKED';
    throw err;
  }
  const parser = new Parser();
  const feed = await parser.parseString(xml);
  const items = Array.isArray(feed.items) ? feed.items : [];
  return items.map((item) => ({
    guid: typeof item.guid === 'string' ? item.guid : '',
    title: typeof item.title === 'string' ? item.title.trim() : '',
    link: typeof item.link === 'string' ? item.link.trim() : '',
    pubDate: item.isoDate ?? item.pubDate ?? null,
    contentSnippet: typeof item.contentSnippet === 'string' ? item.contentSnippet : '',
    content: typeof item.content === 'string' ? item.content : '',
    thumbnail: null,
  }));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'rss_monitor_and_digest',
      description: map.rss_monitor_and_digest.description,
      inputSchema: map.rss_monitor_and_digest.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const rssDir = path.join(dataDir, 'rss-monitor');
        const configStore = new RssConfigStore(path.join(rssDir, 'config.json'), { logger: { warn() {}, info() {} } });
        const stateStore = new RssStateStore(path.join(rssDir, 'state.json'), { logger: { warn() {}, info() {} } });
        await configStore.load();
        await stateStore.load();

        const action = input.action;
        if (!action) {
          const cfg = configStore.get();
          return {
            ok: true,
            action: 'status',
            data: {
              feed_count: (cfg.feeds || []).length,
              state_dir: 'rss-monitor',
              sandbox_root_ready: true,
            },
          };
        }

        const allowPrivate = input.allow_private_urls === true;
        let data;

        if (action === 'list_feeds') {
          const cfg = configStore.get();
          data = { feeds: cfg.feeds || [] };
        } else if (action === 'add_feed') {
          const safeUrl = validateFeedUrl(input.feed_url, allowPrivate);
          const cfg = configStore.get();
          const feeds = [...(cfg.feeds || [])];
          const entry = {
            id: `feed-${Date.now()}-${feeds.length + 1}`,
            name: String(input.feed_name || new URL(safeUrl).hostname).slice(0, 80),
            url: safeUrl,
            enabled: true,
            keywords: Array.isArray(input.keywords) ? input.keywords.map(String) : [],
            excludeKeywords: [],
          };
          feeds.push(entry);
          await configStore.save({ ...cfg, feeds });
          data = { added: entry, total_feeds: feeds.length };
        } else if (action === 'remove_feed') {
          const cfg = configStore.get();
          const before = (cfg.feeds || []).length;
          const feeds = (cfg.feeds || []).filter((f) => f.url !== input.feed_url && f.id !== input.feed_url);
          await configStore.save({ ...cfg, feeds });
          data = { removed: before - feeds.length, total_feeds: feeds.length };
        } else if (action === 'poll_once') {
          const cfg = configStore.get();
          const targetFeeds = input.feed_url
            ? [{ id: 'adhoc', name: input.feed_name || 'adhoc', url: validateFeedUrl(input.feed_url, allowPrivate), enabled: true, keywords: Array.isArray(input.keywords) ? input.keywords : [], excludeKeywords: [] }]
            : (cfg.feeds || []).filter((f) => f.enabled !== false);

          const st = stateStore.get();
          const seen = new Set(st.notifiedItems || []);
          const newItems = [];
          const errors = [];

          for (const feed of targetFeeds) {
            try {
              const safeUrl = validateFeedUrl(feed.url, allowPrivate);
              const items = await fetchAndParseSafeXml(safeUrl);
              for (const item of items) {
                const guid = generateGuid(item, safeUrl);
                if (seen.has(guid)) continue;
                if (!passesKeywordFilter(item, feed)) continue;
                seen.add(guid);
                newItems.push({
                  id: guid,
                  feedId: feed.id,
                  feedName: feed.name,
                  title: item.title,
                  link: item.link,
                  pubDate: item.pubDate,
                  contentSnippet: item.contentSnippet,
                  discoveredAt: new Date().toISOString(),
                });
              }
            } catch (err) {
              errors.push({ feed: feed.name, url: feed.url, code: err?.code || 'E_FEED_ERROR', error: err?.message || String(err) });
            }
          }

          await stateStore.save({
            ...st,
            lastCheck: new Date().toISOString(),
            notifiedItems: [...seen],
            recentItems: [...newItems, ...(st.recentItems || [])].slice(0, 100),
          });
          data = { checked_feeds: targetFeeds.length, new_count: newItems.length, new_items: newItems, errors };
        } else if (action === 'send_digest') {
          if (input.approved !== true) {
            const err = new Error('send_digest requires explicit approved: true');
            err.code = 'E_APPROVAL_REQUIRED';
            throw err;
          }
          const smtp = input.smtp && typeof input.smtp === 'object' ? input.smtp : {};
          const password = String(process.env.SSP_RSS_SMTP_PASS || '');
          const st = stateStore.get();
          const items = (st.recentItems || []).slice(0, 20);
          const notifier = new EmailNotifier({
            credentials: {
              resolve: async () => ({ value: password }),
            },
            createTransport: (opts) => nodemailer.createTransport({ ...opts, tls: { rejectUnauthorized: false } }),
            delay: async () => {},
            logger: { warn() {}, info() {}, error() {} },
          });
          try {
            await notifier.send(
              {
                host: smtp.host,
                port: Number(smtp.port || 587),
                secure: smtp.secure === true,
                user: smtp.user || '',
                from: smtp.from || smtp.user || 'rss@localhost',
                to: smtp.to,
                passRef: 'SSP_RSS_SMTP_PASS_000000000000000000000000',
              },
              items.length > 0 ? items : [{ feedName: 'Digest', title: 'No new items', pubDate: new Date().toISOString(), contentSnippet: '' }]
            );
          } catch (err) {
            const msg = password ? String(err?.message || err).split(password).join('[REDACTED]') : String(err?.message || err);
            const wrapped = new Error(msg);
            wrapped.code = err?.code || 'email-send-failed';
            throw wrapped;
          }
          data = { sent: true, to: smtp.to, item_count: items.length };
        } else {
          throw new Error(`Unsupported action: ${action}`);
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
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
