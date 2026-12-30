import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { createHttpClient } from './core/lib/http.js';
import { createAuth } from './core/lib/auth.js';
import { createCalendarApi } from './core/lib/calendar-api.js';
import { createTasksApi } from './core/lib/tasks-api.js';
import { resolvePluginPaths } from './core/lib/paths.js';
import { resolveTimeZone, toRfc3339, partsInZone } from './core/lib/time.js';
import { createGuard } from './core/lib/guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateSafeId(val, label) {
  const s = String(val ?? '').trim();
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw Object.assign(new Error(`Invalid ${label}: traversal characters are forbidden`), { code: 'E_INVALID_INPUT' });
  }
  return s;
}

function validateOptionalUrl(raw) {
  if (!raw) return undefined;
  let u;
  try { u = new URL(String(raw)); } catch { throw Object.assign(new Error(`Invalid endpoint override URL: ${raw}`), { code: 'E_INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(`Rejected non-HTTP(S) endpoint URL: ${u.protocol}`), { code: 'E_INVALID_URL' });
  }
  return String(raw).replace(/\/+$/, '');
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
        const paths = resolvePluginPaths({ dataDir: sandbox.root });

        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              configured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
              token_file_exists: fs.existsSync(paths.tokenFile),
              sandbox_root_ready: true,
            },
          };
        }

        if ((action === 'create_event' || action === 'create_task') && input.approved !== true) {
          throw Object.assign(
            new Error(`Approval required for mutating action "${action}": pass approved=true explicitly.`),
            { code: 'E_APPROVAL_REQUIRED' }
          );
        }

        const ov = input.endpoint_overrides && typeof input.endpoint_overrides === 'object' ? input.endpoint_overrides : {};
        const tokenUrl = validateOptionalUrl(ov.tokenUrl || process.env.GOOGLE_TOKEN_URL);
        const calendarBaseUrl = validateOptionalUrl(ov.calendarBaseUrl || process.env.GOOGLE_CALENDAR_BASE_URL) || 'https://www.googleapis.com/calendar/v3';
        const tasksBaseUrl = validateOptionalUrl(ov.tasksBaseUrl || process.env.GOOGLE_TASKS_BASE_URL) || 'https://tasks.googleapis.com/tasks/v1';

        if (input.time_zone) {
          try {
            new Intl.DateTimeFormat('en-US', { timeZone: String(input.time_zone) }).format(new Date());
            const tz = resolveTimeZone(input.time_zone, null);
            partsInZone(Date.now(), tz);
          } catch (e) {
            throw Object.assign(new Error(`Invalid timezone: ${input.time_zone}`), { code: 'E_INVALID_TIMEZONE' });
          }
        }
        if (input.time_min && input.time_max) {
          const tMin = Date.parse(input.time_min);
          const tMax = Date.parse(input.time_max);
          if (!Number.isFinite(tMin) || !Number.isFinite(tMax)) {
            throw Object.assign(new Error('Invalid ISO/RFC3339 time_min or time_max'), { code: 'E_INVALID_TIME_RANGE' });
          }
          if (tMin > tMax) {
            throw Object.assign(new Error(`Inverted time range: time_min (${input.time_min}) > time_max (${input.time_max})`), { code: 'E_INVALID_TIME_RANGE' });
          }
        }

        const guard = createGuard({ config: { readOnly: false, requireConfirmForWrites: true } });
        const httpClient = createHttpClient({ timeoutMs: 15000 });
        const auth = createAuth({
          config: {
            tokenFile: paths.tokenFile,
            clientSecretFile: paths.clientSecretFile,
            ...(tokenUrl ? { oauthTokenUrl: tokenUrl } : {}),
          },
          http: httpClient,
        });
        const calApi = createCalendarApi({ http: httpClient, auth, baseUrl: calendarBaseUrl });
        const tasksApi = createTasksApi({ http: httpClient, auth, baseUrl: tasksBaseUrl });

        let data;
        if (action === 'list_calendars') {
          data = await calApi.listCalendars();
        } else if (action === 'list_events') {
          const calId = validateSafeId(input.calendar_id || 'primary', 'calendar_id');
          const tz = input.time_zone ? resolveTimeZone(input.time_zone) : 'UTC';
          const query = {};
          if (input.time_min) query.timeMin = toRfc3339(Date.parse(input.time_min), tz);
          if (input.time_max) query.timeMax = toRfc3339(Date.parse(input.time_max), tz);
          data = await calApi.listEvents(calId, query);
        } else if (action === 'create_event') {
          guard.assertWrite({ confirm: input.approved === true }, 'create_event');
          const calId = validateSafeId(input.calendar_id || 'primary', 'calendar_id');
          data = await calApi.createEvent(calId, input.payload || {});
        } else if (action === 'list_tasklists') {
          data = await tasksApi.listTaskLists();
        } else if (action === 'list_tasks') {
          const tlId = validateSafeId(input.tasklist_id || '@default', 'tasklist_id');
          data = await tasksApi.listTasks(tlId);
        } else if (action === 'create_task') {
          guard.assertWrite({ confirm: input.approved === true }, 'create_task');
          const tlId = validateSafeId(input.tasklist_id || '@default', 'tasklist_id');
          data = await tasksApi.createTask(tlId, input.payload || {});
        } else {
          throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'E_INVALID_INPUT' });
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data ?? ''));
        return {
          ok: true,
          action,
          data,
          ...(pi.flagged ? { security_warnings: pi.flags } : {}),
        };
      },
    },
  ];
}
