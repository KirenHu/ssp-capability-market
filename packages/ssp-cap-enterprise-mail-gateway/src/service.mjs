import './lib/quiet_sqlite.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import { normalizeAccount, scrub, secretValues } from './core/lib/accounts.js';
import { MailCache } from './core/lib/cache.js';
import { markdownToHtml, renderBody } from './core/lib/compose.js';
import { Drafts } from './core/lib/drafts.js';
import { ImapPool, listFolders } from './core/lib/imap.js';
import { assertNoInjection, smtpSend, validateRecipients } from './core/lib/smtp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const vreq = createRequire(new URL('../vendor/_anchor.cjs', import.meta.url));
const { simpleParser } = vreq('mailparser');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'mail_parse_compose_and_draft',
      description: map.mail_parse_compose_and_draft.description,
      inputSchema: map.mail_parse_compose_and_draft.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        if (typeof input.eml_path === 'string' && input.eml_path.length > 0) {
          sandbox.resolve(input.eml_path, { mustExist: false, allowRoot: true });
        }

        const drafts = new Drafts(path.join(dataDir, 'mail', 'drafts'));
        const action = input.action || 'list_drafts';

        if (action === 'list_drafts') {
          const list = await drafts.list();
          return { ok: true, action, data: list };
        }

        if (action === 'parse_eml') {
          if (!input.eml_path) throw new Error('eml_path is required');
          const abs = sandbox.resolve(input.eml_path, { mustExist: true, allowRoot: false });
          const rawBuf = fs.readFileSync(abs);
          const parsed = await simpleParser(rawBuf);
          const out = {
            subject: parsed.subject || '',
            from: parsed.from?.text || '',
            to: parsed.to?.text || '',
            date: parsed.date ? parsed.date.toISOString() : null,
            text: parsed.text || '',
            html_length: typeof parsed.html === 'string' ? parsed.html.length : 0,
            attachment_count: Array.isArray(parsed.attachments) ? parsed.attachments.length : 0,
          };
          const pi = sanitizeUntrustedText(`${out.subject}\n${out.text}`).flags;
          if (input.cache_account) {
            const cache = new MailCache(path.join(dataDir, 'mail', 'cache.db'));
            try {
              cache.putMessage({
                account: String(input.cache_account),
                folder: 'INBOX',
                uid: String(Date.now()),
                msgid: parsed.messageId || `<local-${Date.now()}@ssp>`,
                subject: out.subject,
                from_addr: out.from,
                to_json: JSON.stringify([out.to]),
                date: parsed.date ? parsed.date.getTime() : Date.now(),
                snippet: out.text.slice(0, 200),
                body_text: out.text,
                size: rawBuf.length,
                synced_at: Date.now(),
              });
            } finally {
              cache.close();
            }
          }
          return { ok: true, action, data: out, ...(pi.length > 0 ? { security_warnings: pi } : {}) };
        }

        if (action === 'compose_html') {
          const subject = String(input.subject || '');
          const to = Array.isArray(input.to) ? input.to : [];
          assertNoInjection({ subject, to });
          if (to.length > 0) validateRecipients(to);
          const rendered = renderBody({ format: 'markdown', text: String(input.markdown_body || '') });
          return { ok: true, action, data: { subject, to, text: rendered.text, html: rendered.html } };
        }

        if (action === 'create_draft') {
          const subject = String(input.subject || '');
          const to = Array.isArray(input.to) ? input.to : [];
          assertNoInjection({ subject, to });
          const html = input.markdown_body ? markdownToHtml(input.markdown_body) : '';
          const saved = await drafts.save({
            account: 'default',
            to: to.join(', '),
            subject,
            text: String(input.markdown_body || ''),
            html,
            format: 'markdown',
          });
          return { ok: true, action, data: saved };
        }

        if (action === 'get_draft') {
          if (!input.draft_id) throw new Error('draft_id is required');
          if (String(input.draft_id).includes('..') || String(input.draft_id).includes('/') || String(input.draft_id).includes('\\')) {
            throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid draft_id traversal: ${input.draft_id}`);
          }
          const d = await drafts.read(String(input.draft_id));
          if (!d) throw new Error(`Draft not found: ${input.draft_id}`);
          return { ok: true, action, data: d };
        }

        if (action === 'delete_draft') {
          if (!input.draft_id) throw new Error('draft_id is required');
          if (String(input.draft_id).includes('..') || String(input.draft_id).includes('/') || String(input.draft_id).includes('\\')) {
            throw new SandboxError('E_SANDBOX_VIOLATION', `Invalid draft_id traversal: ${input.draft_id}`);
          }
          await drafts.remove(String(input.draft_id));
          return { ok: true, action, data: { deleted: true, draft_id: String(input.draft_id) } };
        }

        throw new Error(`Unsupported mail_parse_compose_and_draft action: ${action}`);
      },
    },
    {
      name: 'mail_imap_smtp_gateway',
      description: map.mail_imap_smtp_gateway.description,
      inputSchema: map.mail_imap_smtp_gateway.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const action = input.action;
        if (!action) {
          return { ok: true, action: 'status', result: { sandbox_ready: true } };
        }

        const rawAcc = input.account && typeof input.account === 'object' ? input.account : {};
        const acc = normalizeAccount({
          id: rawAcc.id || 'tenant-mail',
          type: 'imap-smtp',
          address: rawAcc.address || rawAcc.user || 'ops@example.com',
          auth: { method: 'password', user: rawAcc.user || rawAcc.address || 'ops@example.com' },
          secrets: { password: process.env.MAIL_PASSWORD || '' },
          send: rawAcc.send || {
            protocol: 'smtp',
            host: rawAcc.smtp_host || rawAcc.host || '',
            port: rawAcc.smtp_port || rawAcc.port || 587,
            security: rawAcc.smtp_security || rawAcc.security || 'tls',
          },
          receive: rawAcc.receive || {
            protocol: 'imap',
            host: rawAcc.imap_host || rawAcc.host || '',
            port: rawAcc.imap_port || rawAcc.port || 993,
            security: rawAcc.imap_security || rawAcc.security || 'tls',
          },
          allowSelfSigned: rawAcc.allowSelfSigned === true,
        });

        try {
          if (action === 'smtp_send') {
            if (input.approved !== true) {
              const e = new Error('smtp_send requires explicit approved=true');
              e.code = 'E_APPROVAL_REQUIRED';
              throw e;
            }
            const to = Array.isArray(input.to) ? input.to : [];
            if (to.length === 0) throw new Error('to is required');
            assertNoInjection({ to, subject: input.subject || '' });
            validateRecipients(to);
            const sent = await smtpSend(acc, {
              to,
              subject: String(input.subject || ''),
              text: String(input.text || ''),
              html: input.html ? String(input.html) : undefined,
            });
            return { ok: true, action, result: { messageId: sent.messageId, from: sent.from, accepted: sent.accepted } };
          }

          if (action === 'imap_list_folders') {
            const pool = new ImapPool();
            try {
              const folders = await listFolders(pool, acc);
              return { ok: true, action, result: { folders } };
            } finally {
              await pool.close();
            }
          }

          if (action === 'cache_search') {
            const cache = new MailCache(path.join(dataDir, 'mail', 'cache.db'));
            try {
              const q = String(input.query || '').trim();
              const allMsgs = cache.accountMessages(acc.id, 500);
              const terms = q ? q.split(/\s+/).filter(Boolean) : [];
              const ftsKeys = terms.length > 0 ? cache.ftsFilter(acc.id, terms) : null;
              const hits = ftsKeys
                ? allMsgs.filter((m) => ftsKeys.has(`${m.folder}\u0000${m.uid}`))
                : allMsgs;
              return { ok: true, action, result: { count: hits.length, messages: hits } };
            } finally {
              cache.close();
            }
          }

          throw new Error(`Unsupported mail_imap_smtp_gateway action: ${action}`);
        } catch (err) {
          if (err?.code === 'E_APPROVAL_REQUIRED') throw err;
          const clean = new Error(scrub(err?.message || String(err), secretValues([acc])));
          clean.code = err?.code || 'E_MAIL_ERROR';
          if (err?.responseCode) clean.responseCode = err.responseCode;
          throw clean;
        }
      },
    },
  ];
}
