/**
 * SSP Service Adapter for ssp-cap-email-archive-mime-forensics
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupThreads, loadArchive, scanArchive } from './core/archive.mjs';
import { buildExport } from './core/export.mjs';
import { renderBrief, renderMarkdown } from './core/report.mjs';
import { triageAll } from './core/triage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function collectPromptInjectionFlags(messages, sandbox) {
  const flags = [];
  for (const m of messages) {
    const s = sandbox.sanitizeUntrustedText(m.subject || '', { field: 'subject' });
    if (s.flagged) flags.push(...s.flags.map((f) => ({ ...f, message_id: m.messageId || m.file })));
    const b = sandbox.sanitizeUntrustedText((m.text || '').slice(0, 4096), { field: 'body' });
    if (b.flagged) flags.push(...b.flags.map((f) => ({ ...f, message_id: m.messageId || m.file })));
  }
  return flags;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('mailbox_scan_and_threads', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.archive_path !== 'string') {
        throw new Error('Missing required string parameter: archive_path');
      }
      const absArchive = sandbox.resolve(args.archive_path, { mustExist: true, allowRoot: true });
      const action = args.action || 'threads';
      if (action === 'scan') {
        const sc = await scanArchive(absArchive);
        return { action: 'scan', archive_path: sandbox.toRelative(absArchive), ...sc };
      }
      const loaded = await loadArchive(absArchive);
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      let msgs = loaded.messages;
      if (query) {
        msgs = msgs.filter((m) =>
          `${m.subject || ''} ${m.from || ''} ${m.text || ''}`.toLowerCase().includes(query)
        );
      }
      const threads = groupThreads(msgs);
      const top = Number.isInteger(args.top) && args.top > 0 ? args.top : threads.length;
      const flags = collectPromptInjectionFlags(msgs, sandbox);
      return {
        archive_path: sandbox.toRelative(absArchive),
        file_count: loaded.files.length,
        message_count: msgs.length,
        thread_count: threads.length,
        threads: threads.slice(0, top).map((th) => ({
          ...th,
          messages: th.messages.map((m) => ({
            subject: m.subject,
            from: m.from,
            to: m.to,
            dateIso: m.dateIso,
            text: m.text,
            attachments: m.attachments,
            file: sandbox.toRelative(m.file),
          })),
        })),
        skipped: loaded.skipped,
        prompt_injection_flags: flags,
      };
    }),

    mkTool('mailbox_triage_and_export', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.archive_path !== 'string') {
        throw new Error('Missing required string parameter: archive_path');
      }
      const absArchive = sandbox.resolve(args.archive_path, { mustExist: true, allowRoot: true });
      const loaded = await loadArchive(absArchive);
      const triaged = triageAll(loaded.messages);
      const flags = collectPromptInjectionFlags(loaded.messages, sandbox);
      const fmt = String(args.format || 'json').toLowerCase();
      const bucket = args.include_all ? 'all' : 'action';

      let outputContent = null;
      let exportedRows = null;
      if (fmt === 'csv') {
        const exp = buildExport(triaged.groups || triaged, { root: absArchive, bucket });
        outputContent = exp.csv;
        exportedRows = exp.rows;
      } else if (fmt === 'markdown' || fmt === 'md') {
        outputContent = renderMarkdown(triaged, { root: absArchive });
      } else if (fmt === 'brief') {
        outputContent = renderBrief(triaged);
      } else {
        outputContent = JSON.stringify(triaged, null, 2);
      }

      let writtenPath = null;
      if (args.out_path) {
        const absOut = sandbox.resolve(args.out_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, outputContent, 'utf8');
        writtenPath = sandbox.toRelative(absOut);
      }

      return {
        archive_path: sandbox.toRelative(absArchive),
        format: fmt,
        message_count: loaded.messages.length,
        out_path: writtenPath,
        row_count: exportedRows ? exportedRows.length : loaded.messages.length,
        content: writtenPath ? undefined : outputContent,
        triage_counts: Object.fromEntries(Object.entries(triaged.groups || {}).map(([k, v]) => [k, v.length])),
        prompt_injection_flags: flags,
      };
    }),
  ];
}
