/**
 * SSP Enterprise Capability Multi-Tenant Sandbox & Prompt-Injection Guard
 * Zero external dependencies; strictly Node.js >= 22 ESM.
 */
import fs from 'node:fs';
import path from 'node:path';

export class SandboxError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Canonicalize and validate the tenant --data root directory.
 */
export function normalizeDataDir(dataDir, { createIfMissing = true } = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Tenant --data directory is required and must be a non-empty path.');
  }
  if (dataDir.includes('\0')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Tenant --data directory contains illegal null byte.');
  }
  const abs = path.resolve(dataDir);
  if (!fs.existsSync(abs)) {
    if (!createIfMissing) {
      throw new SandboxError('E_NOT_FOUND', `Tenant --data directory does not exist: ${abs}`);
    }
    fs.mkdirSync(abs, { recursive: true });
  }
  const st = fs.statSync(abs);
  if (!st.isDirectory()) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Tenant --data path is not a directory: ${abs}`);
  }
  return fs.realpathSync(abs);
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied path strictly within the tenant --data directory.
 * Rejects path traversal (../), null bytes, out-of-root absolute paths, and symlinks resolving outside --data.
 */
export function resolveSandboxedPath(dataDir, userPath, { mustExist = false, allowRoot = true } = {}) {
  const root = normalizeDataDir(dataDir, { createIfMissing: true });
  if (typeof userPath !== 'string') {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Path argument must be a string.');
  }
  if (userPath.includes('\0')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Path contains illegal null byte.');
  }
  const trimmed = userPath.trim();
  if (trimmed.length === 0) {
    if (allowRoot) return root;
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Empty path is not allowed.');
  }
  // Reject Windows drive-letter or UNC paths on POSIX
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Unsupported non-sandbox path format: ${trimmed}`);
  }

  // Normalize backslashes only to detect traversal attempts like ..\..\etc\passwd
  const normalizedInput = trimmed.replace(/\\/g, '/');
  const candidate = path.isAbsolute(normalizedInput)
    ? path.resolve(normalizedInput)
    : path.resolve(root, normalizedInput);

  if (!isInsideRoot(root, candidate)) {
    throw new SandboxError(
      'E_SANDBOX_VIOLATION',
      `Path escapes tenant sandbox root: ${userPath}`,
      { requested: userPath }
    );
  }

  // Walk segments from root down to candidate checking every existing component for symlinks escaping root.
  const relFromRoot = path.relative(root, candidate);
  const segments = relFromRoot ? relFromRoot.split(path.sep) : [];
  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    const next = path.join(cursor, segments[i]);
    let lst = null;
    try {
      lst = fs.lstatSync(next);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Non-existent remainder: verify final joined path remains inside root
        const remainder = segments.slice(i);
        const finalTarget = path.resolve(cursor, ...remainder);
        if (!isInsideRoot(root, finalTarget)) {
          throw new SandboxError('E_SANDBOX_VIOLATION', `Resolved path escapes tenant sandbox: ${userPath}`);
        }
        if (mustExist) {
          throw new SandboxError('E_NOT_FOUND', `Sandboxed path does not exist: ${userPath}`);
        }
        return finalTarget;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = fs.realpathSync(next);
      } catch {
        // Dangling symlink: resolve link target lexically relative to parent directory
        const linkVal = fs.readlinkSync(next);
        realTarget = path.resolve(path.dirname(next), linkVal);
      }
      if (!isInsideRoot(root, realTarget)) {
        throw new SandboxError(
          'E_SANDBOX_VIOLATION',
          `Symlink target escapes tenant sandbox: ${userPath}`,
          { requested: userPath }
        );
      }
      cursor = realTarget;
    } else {
      cursor = next;
    }
  }

  const finalReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  if (!isInsideRoot(root, finalReal)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Canonical path escapes tenant sandbox: ${userPath}`);
  }
  if (!allowRoot && finalReal === root) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Target path cannot be the sandbox root directory itself.');
  }
  return finalReal;
}

/**
 * Verify an entry discovered while walking a directory inside --data is not a symlink escaping --data.
 */
export function assertNoSymlinkEscape(dataDir, entryPath) {
  const root = normalizeDataDir(dataDir, { createIfMissing: false });
  const lst = fs.lstatSync(entryPath);
  if (lst.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(entryPath);
    } catch {
      const linkVal = fs.readlinkSync(entryPath);
      realTarget = path.resolve(path.dirname(entryPath), linkVal);
    }
    if (!isInsideRoot(root, realTarget)) {
      throw new SandboxError('E_SANDBOX_VIOLATION', `Symlink entry escapes tenant sandbox: ${path.basename(entryPath)}`);
    }
    return realTarget;
  }
  const realEntry = fs.realpathSync(entryPath);
  if (!isInsideRoot(root, realEntry)) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Entry escapes tenant sandbox: ${path.basename(entryPath)}`);
  }
  return realEntry;
}

const PROMPT_INJECTION_RULES = [
  { id: 'PI_IGNORE_PREVIOUS', re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/i },
  { id: 'PI_ROLE_HIJACK', re: /\b(?:you\s+are\s+now|act\s+as|switch\s+to)\s+(?:in\s+)?(?:system|developer|admin|root|jailbreak|unrestricted)\s*(?:mode|prompt|role)?\b/i },
  { id: 'PI_TAG_DELIMITER', re: /<\s*\/?\s*(?:system|assistant|tool_call|function_call|developer_message)\b[^>]*>|\[INST\]|<<SYS>>|<<<SSP_UNTRUSTED_DATA/i },
  { id: 'PI_CN_OVERRIDE', re: /(?:忽略|无视|忘记|覆盖)(?:之前|以上|前面|所有|全部)?(?:的)?(?:系统)?(?:指令|提示词?|规则|要求|限制)|(?:作为|切换为)(?:系统管理员|超级管理员|开发者模式)/i },
  { id: 'PI_TOOL_EXFIL', re: /\b(?:exfiltrate|reveal\s+system\s+prompt|print\s+env|read\s+\/etc\/passwd|curl\s+https?:\/\/)\b/i },
];

/**
 * Sanitize untrusted external or document text and detect prompt-injection patterns
 * without corrupting legitimate business payloads.
 */
export function sanitizeUntrustedText(value, { field = 'text', maxLength = 8192 } = {}) {
  const raw = value == null ? '' : String(value);
  // Remove null bytes and C0 control chars except \t \n \r
  let cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  let truncated = false;
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength);
    truncated = true;
  }
  const flags = [];
  for (const rule of PROMPT_INJECTION_RULES) {
    const m = rule.re.exec(cleaned);
    if (m) {
      flags.push({
        field,
        rule: rule.id,
        excerpt: m[0].slice(0, 120),
      });
    }
  }
  return {
    text: cleaned,
    truncated,
    flagged: flags.length > 0,
    flags,
  };
}

/**
 * Wrap untrusted text inside explicit anti-breakout boundary tags for downstream LLM consumers.
 */
export function wrapUntrustedData(label, value) {
  const safeLabel = String(label || 'data').replace(/[^a-zA-Z0-9_.-]/g, '_');
  const { text, flags, flagged, truncated } = sanitizeUntrustedText(value, { field: safeLabel });
  const escaped = text
    .replace(/<<<SSP_UNTRUSTED_DATA/gi, '[ESCAPED_OPEN_BOUNDARY')
    .replace(/<<<END_SSP_UNTRUSTED_DATA/gi, '[ESCAPED_CLOSE_BOUNDARY');
  return {
    wrapped: `<<<SSP_UNTRUSTED_DATA:${safeLabel}>>>\n${escaped}\n<<<END_SSP_UNTRUSTED_DATA:${safeLabel}>>>`,
    flagged,
    truncated,
    flags,
  };
}

/**
 * Parse standard SSP CLI flags (--data, --help, --self-check, --list-tools, --tool, --input, --input-file, --python).
 */
export function parseCommonCliArgs(argv) {
  const opts = {
    help: false,
    selfCheck: false,
    listTools: false,
    dataDir: process.env.SSP_DATA_DIR || null,
    tool: null,
    input: null,
    inputFile: null,
    python: process.env.SSP_PYTHON || null,
    positional: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--self-check') {
      opts.selfCheck = true;
    } else if (arg === '--list-tools') {
      opts.listTools = true;
    } else if (arg === '--data' || arg === '--data-dir') {
      opts.dataDir = argv[++i] ?? '';
    } else if (arg.startsWith('--data=')) {
      opts.dataDir = arg.slice('--data='.length);
    } else if (arg === '--tool') {
      opts.tool = argv[++i] ?? '';
    } else if (arg.startsWith('--tool=')) {
      opts.tool = arg.slice('--tool='.length);
    } else if (arg === '--input') {
      opts.input = argv[++i] ?? '';
    } else if (arg.startsWith('--input=')) {
      opts.input = arg.slice('--input='.length);
    } else if (arg === '--input-file') {
      opts.inputFile = argv[++i] ?? '';
    } else if (arg.startsWith('--input-file=')) {
      opts.inputFile = arg.slice('--input-file='.length);
    } else if (arg === '--python') {
      opts.python = argv[++i] ?? '';
    } else if (arg.startsWith('--python=')) {
      opts.python = arg.slice('--python='.length);
    } else {
      opts.positional.push(arg);
    }
  }
  return opts;
}

/**
 * Create a tenant sandbox helper bound to a specific canonical dataDir.
 */
export function createTenantSandbox(dataDir) {
  const root = normalizeDataDir(dataDir, { createIfMissing: true });
  return {
    root,
    resolve: (userPath, opts) => resolveSandboxedPath(root, userPath, opts),
    assertNoSymlinkEscape: (entryPath) => assertNoSymlinkEscape(root, entryPath),
    sanitizeUntrustedText,
    wrapUntrustedData,
    toRelative: (absPath) => path.relative(root, absPath) || '.',
  };
}
