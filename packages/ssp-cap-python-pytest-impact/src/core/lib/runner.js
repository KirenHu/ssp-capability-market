// Bridge to the Python analyser.
//
// One request on stdin, one JSON response on stdout, no shell. The interpreter is
// chosen explicitly (config, then SSP_PYTHON_BIN, then python3, then the
// Windows `py -3` launcher, then python). On Windows the bare `python` name can
// resolve to the Store alias stub, which exits without output — that case falls
// through to the next candidate instead of failing the analysis.

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const PYTHON_DIR = path.join(PACKAGE_ROOT, 'python')

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

export function candidateInterpreters(configured) {
  const list = []
  if (configured) list.push({ command: configured, args: [] })
  if (process.env.SSP_PYTHON) {
    list.push({ command: process.env.SSP_PYTHON, args: [] })
  }
  if (process.env.SSP_PYTHON_BIN) {
    list.push({ command: process.env.SSP_PYTHON_BIN, args: [] })
  }
  list.push({ command: 'python3', args: [] })
  if (process.platform === 'win32') list.push({ command: 'py', args: ['-3'] })
  list.push({ command: 'python', args: [] })

  const seen = new Set()
  return list.filter((entry) => {
    const key = `${entry.command}\u0000${entry.args.join(' ')}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function environment() {
  return {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONIOENCODING: 'utf-8',
  }
}

function attempt(interpreter, request, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(interpreter.command, [...interpreter.args, '-I', '-S', '-X', 'utf8', path.join(PYTHON_DIR, 'launch.py'), '--bridge'], {
        cwd: PYTHON_DIR,
        env: environment(),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let truncated = false

    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener?.('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }

    const kill = (reason) => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      finish(Object.assign(new Error(reason), { code: reason }))
    }

    const timer = setTimeout(() => kill('PYTHON_TIMEOUT'), Math.max(1000, timeoutMs))
    const onAbort = () => kill('ABORTED')
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener?.('abort', onAbort, { once: true })
    }

    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.on('error', (error) => finish(error))
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        truncated = true
        kill('OUTPUT_TOO_LARGE')
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      if (Buffer.byteLength(stderr) > MAX_OUTPUT_BYTES) kill('OUTPUT_TOO_LARGE')
    })
    child.on('close', (code) => {
      if (settled) return
      if (truncated) {
        finish(Object.assign(new Error('the analyser produced too much output'), { code: 'OUTPUT_TOO_LARGE' }))
        return
      }
      const line = stdout
        .split(/\r?\n/)
        .map((text) => text.trim())
        .filter(Boolean)
        .pop()
      if (!line) {
        finish(
          Object.assign(
            new Error(
              `no response from the analyser (exit ${code})${stderr ? `: ${stderr.trim().slice(0, 400)}` : ''}`,
            ),
            { code: 'NO_RESPONSE' },
          ),
        )
        return
      }
      let payload
      try {
        payload = JSON.parse(line)
      } catch (error) {
        finish(
          Object.assign(new Error(`could not parse the analyser response: ${error.message}`), {
            code: 'BAD_RESPONSE',
          }),
        )
        return
      }
      if (!payload.ok) {
        const detail = payload.error ?? {}
        finish(
          Object.assign(new Error(detail.message ?? 'analysis failed'), {
            code: detail.code ?? 'ANALYSIS_FAILED',
            detail,
          }),
        )
        return
      }
      finish(null, payload)
    })

    try {
      child.stdin.end(JSON.stringify(request), 'utf8')
    } catch (error) {
      finish(error)
    }
  })
}

/**
 * Run one bridge request.
 * @returns {Promise<{result: object, text: string}>}
 */
export async function runBridge(request, { python, timeoutMs = 120000, signal } = {}) {
  signal?.throwIfAborted()
  const candidates = candidateInterpreters(python)
  const tried = []
  for (const interpreter of candidates) {
    tried.push(interpreter.command)
    try {
      const payload = await attempt(interpreter, request, { timeoutMs, signal })
      return { result: payload.result ?? {}, text: payload.text ?? '' }
    } catch (error) {
      // A missing interpreter (ENOENT) or a launcher stub that produced nothing is
      // a reason to try the next candidate; anything else is a real failure.
      if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'NO_RESPONSE') continue
      throw error
    }
  }
  throw Object.assign(
    new Error(
      `no working Python interpreter found (tried ${tried.join(', ')}); install Python 3.11+ or set SSP_PYTHON_BIN`,
    ),
    { code: 'PYTHON_NOT_FOUND', detail: { tried } },
  )
}
