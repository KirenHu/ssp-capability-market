import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { DavError } from './core/src/http.js';
import { parseICalendar, projectEvent } from './core/src/ical.js';
import { ICloudAccount } from './core/src/icloud.js';
import { parseVCard } from './core/src/vcard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertSafeHref(href) {
  if (!href) return;
  const decoded = decodeURIComponent(String(href));
  if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0') || /^\/?etc\//i.test(decoded)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid calendar_href containing traversal: ${href}`);
  }
}

function validateBaseUrl(raw) {
  if (!raw) return null;
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    throw new DavError(`Invalid CalDAV base_url: ${raw}`, { code: 'E_INVALID_URL' });
  }
  const isLoop = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoop)) {
    throw new DavError(`Rejected unsafe CalDAV scheme: ${u.protocol}`, { code: 'E_INVALID_URL' });
  }
  return u.origin;
}

function redactPassword(err, password) {
  if (!password) return err;
  if (err && typeof err.message === 'string') {
    err.message = err.message.split(password).join('***REDACTED***');
  }
  if (err && typeof err.detail === 'string') {
    err.detail = err.detail.split(password).join('***REDACTED***');
  }
  return err;
}

function makeAccount(input) {
  const baseUrl = validateBaseUrl(input.base_url || process.env.CALDAV_BASE_URL || '');
  const username = String(input.username || process.env.CALDAV_USERNAME || '').trim();
  const password = String(input.password || process.env.CALDAV_PASSWORD || '').trim();
  if (!username || !password) {
    throw new DavError('CALDAV_USERNAME and CALDAV_PASSWORD are required.', { code: 'E_NOT_CONFIGURED' });
  }
  const account = new ICloudAccount({
    username,
    password,
    zone: input.timezone || 'Asia/Shanghai',
    timeoutMs: 10000,
    ...(baseUrl ? { calendarHost: baseUrl, contactsHost: baseUrl } : {}),
  });
  return { account, password };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'caldav_carddav_ops',
      description: map.caldav_carddav_ops.description,
      inputSchema: map.caldav_carddav_ops.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.calendar_href === 'string' && input.calendar_href.length > 0) {
          assertSafeHref(input.calendar_href);
        }

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.CALDAV_USERNAME && process.env.CALDAV_PASSWORD),
              base_url: process.env.CALDAV_BASE_URL || 'https://caldav.icloud.com',
            },
          };
        }

        if (action === 'parse_ics') {
          const rawIcs = String(input.raw_ics || '');
          const parsed = parseICalendar(rawIcs);
          const events = (parsed.events || []).map((ev) => projectEvent(ev, input.timezone || 'Asia/Shanghai'));
          const pi = sanitizeUntrustedText(rawIcs);
          return {
            ok: true,
            action,
            data: { count: events.length, events },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'parse_vcard') {
          const rawVcard = String(input.raw_vcard || '');
          const contact = parseVCard(rawVcard);
          const pi = sanitizeUntrustedText(rawVcard);
          return {
            ok: true,
            action,
            data: { contact },
            ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
          };
        }

        if (action === 'create_event' && input.approved !== true) {
          const err = new Error('create_event requires explicit approved=true before writing to CalDAV server.');
          err.code = 'E_APPROVAL_REQUIRED';
          throw err;
        }

        const { account, password } = makeAccount(input);
        try {
          if (action === 'list_calendars') {
            const calendars = await account.listCalendars();
            return { ok: true, action, data: calendars };
          }
          if (action === 'find_events') {
            const events = await account.findEvents({
              calendar: input.calendar_href,
              from: input.start_iso || new Date().toISOString(),
              to: input.end_iso || new Date(Date.now() + 7 * 86400_000).toISOString(),
            });
            return { ok: true, action, data: events };
          }
          if (action === 'create_event') {
            const saved = await account.saveEvent({
              calendar: input.calendar_href,
              summary: input.summary || 'Untitled Event',
              start: input.start_iso || new Date().toISOString(),
              end: input.end_iso || new Date(Date.now() + 3600_000).toISOString(),
            });
            return { ok: true, action, data: saved };
          }
          throw new Error(`Unsupported action: ${action}`);
        } catch (err) {
          throw redactPassword(err, password);
        }
      },
    },
  ];
}
