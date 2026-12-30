import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { textToAdf } from './core/adf.js';
import { filesFromPaths } from './core/attachments.js';
import { buildJiraConfig } from './core/config.js';
import { assertValidIssueKey, checkAccess, fetchIssue, postComment, renderIssue } from './core/jira.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

async function handleJiraAction(args = {}, ctx = {}) {
  // Stateless readiness probe when invoked with empty args {}
  if (!args || Object.keys(args).length === 0) {
    return {
      ok: true,
      action: 'readiness_probe',
      data: {
        ready: true,
        supported_actions: ['check_access', 'get_issue', 'post_comment', 'convert_adf'],
        supported_api_versions: ['2', '3'],
      },
      prompt_injection_flags: [],
    };
  }

  const action = String(args.action ?? '').trim();
  if (!['check_access', 'get_issue', 'post_comment', 'convert_adf'].includes(action)) {
    const err = new Error(`Unsupported Jira action: ${action || '(empty)'}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  if (action === 'convert_adf') {
    const inputText = String(args.text ?? '');
    const adf = textToAdf(inputText);
    const scan = sanitizeUntrustedText(inputText, { field: 'text' });
    return {
      ok: true,
      action,
      data: { adf },
      prompt_injection_flags: scan.flags,
    };
  }

  const config = buildJiraConfig({
    site: args.site,
    email: args.email,
    token: args.token,
    api: args.api_version,
  });

  if (action === 'check_access') {
    const access = await checkAccess(config);
    const scan = sanitizeUntrustedText(access.text, { field: 'check_access' });
    return {
      ok: access.ok,
      action,
      data: access,
      prompt_injection_flags: scan.flags,
    };
  }

  if (action === 'get_issue') {
    const issueKey = assertValidIssueKey(args.issue_key);
    const issue = await fetchIssue(config, issueKey);
    const rendered = renderIssue(issue);
    const scan = sanitizeUntrustedText(rendered, { field: 'issue' });
    return {
      ok: true,
      action,
      data: {
        key: issue.key,
        api_version: config.api,
        rendered,
        issue,
      },
      prompt_injection_flags: scan.flags,
    };
  }

  if (action === 'post_comment') {
    const issueKey = assertValidIssueKey(args.issue_key);
    const text = String(args.text ?? '');
    if (!text.trim()) {
      const err = new Error('text is required for post_comment.');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    const attachmentPaths = Array.isArray(args.attachment_paths) ? args.attachment_paths : [];
    const files = attachmentPaths.length > 0 ? filesFromPaths(attachmentPaths, ctx.sandbox) : [];
    const posted = await postComment(config, issueKey, text, files);
    return {
      ok: true,
      action,
      data: posted,
      prompt_injection_flags: sanitizeUntrustedText(text, { field: 'comment_text' }).flags,
    };
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const toolSpec = manifest.tools[0];
  return [
    {
      name: toolSpec.name,
      description: toolSpec.description,
      inputSchema: toolSpec.input_schema,
      handler: (args, ctx) => handleJiraAction(args, ctx),
    },
  ];
}
