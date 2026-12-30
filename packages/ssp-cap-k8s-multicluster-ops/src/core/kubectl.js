/**
 * Tenant-sandboxed kubectl execution layer.
 * Safety properties:
 *  - argv array passed directly to executable (shell: false);
 *  - .cmd/.bat wrappers rejected on ALL platforms;
 *  - kubeconfig strictly confined inside --data sandbox (no ~ expansion, no host ~/.kube/config);
 *  - output and runtime strictly bounded via BoundedText;
 *  - kubeconfig contents are never read, logged, or returned; secrets redacted from stderr/stdout.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { SandboxError } from '../lib/sandbox.mjs';
import { KubeError, kubectlFailure, redactKubeSecrets } from './errors.js';

export class BoundedText {
  constructor(limitBytes, mode) {
    this.limit = Math.max(1, limitBytes);
    this.mode = mode === 'tail' ? 'tail' : 'head';
    this.decoder = new StringDecoder('utf8');
    this.text = '';
    this.totalBytes = 0;
    this.overflowed = false;
  }

  push(chunk) {
    this.#append(this.decoder.write(chunk));
  }

  #append(text) {
    if (text.length === 0) return;
    this.totalBytes += Buffer.byteLength(text);
    if (this.mode === 'head') {
      if (Buffer.byteLength(this.text) >= this.limit) {
        this.overflowed = true;
        return;
      }
      this.text += text;
      if (Buffer.byteLength(this.text) > this.limit) {
        this.text = takeByBytes(this.text, this.limit, 'head');
        this.overflowed = true;
      }
      return;
    }
    this.text += text;
    if (Buffer.byteLength(this.text) > this.limit * 2) {
      this.text = takeByBytes(this.text, this.limit * 2, 'tail');
      this.overflowed = true;
    }
  }

  finish() {
    this.#append(this.decoder.end());
    if (this.totalBytes <= this.limit) {
      return { text: this.text, truncated: false, totalBytes: this.totalBytes };
    }
    const text = this.mode === 'tail'
      ? takeByBytes(this.text, this.limit, 'tail')
      : takeByBytes(this.text, this.limit, 'head');
    return { text, truncated: true, totalBytes: this.totalBytes };
  }
}

export function takeByBytes(text, limitBytes, mode = 'head') {
  if (Buffer.byteLength(text) <= limitBytes) return text;
  if (mode === 'tail') {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (Buffer.byteLength(text.slice(mid)) <= limitBytes) high = mid;
      else low = mid + 1;
    }
    let start = low;
    if (start > 0 && start < text.length && /[\uDC00-\uDFFF]/.test(text[start])) start += 1;
    return text.slice(start);
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid)) <= limitBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function assertNoTildeExpansion(rawPath, label) {
  const trimmed = String(rawPath ?? '').trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new SandboxError(
      'E_SANDBOX_VIOLATION',
      `${label} must not reference home directory (~): host ~/.kube/config access is forbidden.`
    );
  }
}

function unsupportedWrapperMessage(candidate) {
  return new KubeError(
    `kubectl at "${candidate}" is a batch wrapper (.cmd/.bat). For security only real executables are permitted.`,
    { code: 'KUBECTL_WRAPPER_UNSUPPORTED' }
  );
}

/**
 * Resolve kubectl executable safely. Rejects .cmd/.bat wrappers on all platforms.
 */
export function resolveKubectl(settings, sandbox) {
  const configured = typeof settings.kubectlPath === 'string' && settings.kubectlPath.trim()
    ? settings.kubectlPath.trim()
    : String(process.env.KUBECTL_PATH ?? '').trim();

  if (!configured) {
    throw new KubeError(
      'kubectl executable is not configured. Pass kubectl_path (inside --data) or set KUBECTL_PATH.',
      { code: 'KUBECTL_REQUIRED' }
    );
  }
  assertNoTildeExpansion(configured, 'kubectlPath');

  const ext = path.extname(configured).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    throw unsupportedWrapperMessage(configured);
  }

  let candidate;
  if (path.isAbsolute(configured)) {
    candidate = path.normalize(configured);
  } else if (sandbox && typeof sandbox.resolve === 'function') {
    candidate = sandbox.resolve(configured, { mustExist: false, allowRoot: false });
  } else {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Relative kubectlPath requires tenant sandbox.');
  }

  const resolvedExt = path.extname(candidate).toLowerCase();
  if (resolvedExt === '.cmd' || resolvedExt === '.bat') {
    throw unsupportedWrapperMessage(candidate);
  }
  if (!isFile(candidate)) {
    throw new KubeError(`kubectl executable not found at "${candidate}".`, { code: 'KUBECTL_NOT_FOUND' });
  }
  return { path: candidate, source: 'configured' };
}

/**
 * Resolve the required kubeconfig strictly confined inside tenant --data sandbox.
 * Forbids ~ expansion, traversal, symlinks outside --data, and host ~/.kube/config.
 */
export function resolveKubeconfig(settings, sandbox) {
  const configured = typeof settings.kubeconfig === 'string' ? settings.kubeconfig.trim() : '';
  if (!configured) {
    throw new KubeError(
      'Kubeconfig path is required and must point to a file inside --data.',
      { code: 'KUBECONFIG_REQUIRED' }
    );
  }
  assertNoTildeExpansion(configured, 'kubeconfig');
  if (!sandbox || typeof sandbox.resolve !== 'function') {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Tenant sandbox is required to resolve kubeconfig.');
  }
  const candidate = sandbox.resolve(configured, { mustExist: false, allowRoot: false });
  if (!isFile(candidate)) {
    throw new KubeError(`Kubeconfig file not found inside tenant sandbox: "${configured}".`, {
      code: 'KUBECONFIG_NOT_FOUND',
    });
  }
  return { args: [`--kubeconfig=${candidate}`], source: 'sandboxed', path: candidate, isExplicitFile: true };
}

function globalArgs(settings, kubeconfig) {
  const args = [...kubeconfig.args];
  if (settings.context) args.push(`--context=${settings.context}`);
  return args;
}

function abortError() {
  const error = new Error('Kubernetes operation was cancelled.');
  error.name = 'AbortError';
  return error;
}

export function runKubectl(settings, commandArgs, options = {}) {
  if (!Array.isArray(commandArgs) || commandArgs.some((item) => typeof item !== 'string')) {
    return Promise.reject(new KubeError('Internal error: kubectl arguments must be strings.', { code: 'INVALID_COMMAND' }));
  }
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(abortError());

  let executable;
  let kubeconfig;
  try {
    executable = resolveKubectl(settings, options.sandbox);
    kubeconfig = resolveKubeconfig(settings, options.sandbox);
  } catch (error) {
    return Promise.reject(error);
  }

  const args = [...globalArgs(settings, kubeconfig), ...commandArgs];
  const timeoutSeconds = options.timeoutSeconds ?? settings.timeoutSeconds;
  const hardTimeoutMs = options.hardTimeoutMs ?? Math.max(1000, timeoutSeconds * 1000 + 5000);
  const outputLimit = options.maxOutputBytes ?? settings.maxOutputBytes;
  const truncateMode = options.truncate === 'tail' ? 'tail' : 'head';
  const stdout = new BoundedText(outputLimit, truncateMode);
  const stderr = new BoundedText(Math.min(outputLimit, 16384), 'head');
  const startedAt = Date.now();

  // Strip host KUBECONFIG so kubectl cannot fall back to host config
  const cleanEnv = { ...process.env };
  delete cleanEnv.KUBECONFIG;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable.path, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: cleanEnv,
        cwd: options.sandbox?.root || process.cwd(),
        shell: false,
      });
    } catch (error) {
      reject(new KubeError(`Could not start kubectl at "${executable.path}": ${error.message}`, { code: 'KUBECTL_SPAWN_FAILED' }));
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killFallback;
    let settleFallback;
    let stopping = false;

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killFallback);
      clearTimeout(settleFallback);
      signal?.removeEventListener('abort', onAbort);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      try { child.kill(); } catch {}
      killFallback = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2000);
      killFallback.unref?.();
      settleFallback = setTimeout(() => {
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
        if (aborted) fail(abortError());
        else if (timedOut) fail(kubectlFailure({ stderr: '', stdout: '', timedOut: true, timeoutSeconds }));
      }, 5000);
      settleFallback.unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, hardTimeoutMs);
    timer.unref?.();
    const onAbort = () => {
      aborted = true;
      stop();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    child.stdout?.on('data', (chunk) => stdout.push(chunk));
    child.stderr?.on('data', (chunk) => stderr.push(chunk));
    child.stdin?.on('error', () => {});
    child.on('error', (error) => {
      fail(new KubeError(`Could not start kubectl at "${executable.path}": ${error.message}`, { code: 'KUBECTL_SPAWN_FAILED' }));
    });
    child.on('close', (exitCode, exitSignal) => {
      const out = stdout.finish();
      const err = stderr.finish();
      const durationMs = Date.now() - startedAt;
      if (aborted) {
        fail(abortError());
        return;
      }
      if (timedOut) {
        fail(kubectlFailure({ stderr: err.text, stdout: out.text, timedOut: true, timeoutSeconds }));
        return;
      }
      const result = {
        stdout: redactKubeSecrets(out.text),
        stderr: redactKubeSecrets(err.text),
        exitCode,
        signal: exitSignal,
        truncated: out.truncated || err.truncated,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        totalBytes: out.totalBytes,
        outputLimit,
        truncateMode,
        timeoutSeconds,
        durationMs,
      };
      if (exitCode !== 0 && options.allowFailure !== true) {
        fail(kubectlFailure(result));
        return;
      }
      done(result);
    });

    try {
      if (options.stdin !== undefined) child.stdin?.end(String(options.stdin), 'utf8');
      else child.stdin?.end();
    } catch {}
  });
}

export function formatKubectlResult(result, options = {}) {
  const parts = [];
  const out = result.stdout.replace(/\s+$/, '');
  const err = result.stderr.replace(/\s+$/, '');
  if (out) parts.push(out);
  if (err) parts.push(out ? `[stderr]\n${err}` : err);
  if (options.includeExitCode === true || result.exitCode !== 0) {
    parts.push(result.exitCode === 0 ? '[exit code: 0]' : result.exitCode === null ? '[exit code: null]' : `[exit code: ${result.exitCode}]`);
  }
  if (result.truncated) {
    const kept = result.truncateMode === 'tail' ? 'last' : 'first';
    const limitBytes = options.limitBytes ?? result.outputLimit;
    const limitKb = typeof limitBytes === 'number' ? Math.round(limitBytes / 1024) : 0;
    const totalKb = Math.ceil(result.totalBytes / 1024);
    parts.push(
      `[output truncated: showing the ${kept} ${limitKb ? `${limitKb} KiB` : 'configured byte limit'} of about ${totalKb} KiB.]`
    );
  }
  return parts.length > 0 ? parts.join('\n\n') : '(kubectl returned no output)';
}
