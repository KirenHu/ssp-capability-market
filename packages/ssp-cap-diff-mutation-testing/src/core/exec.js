/**
 * 跨平台安全命令执行层（macOS / Linux / Windows）。
 *
 * 安全不变量：
 * - 全局禁止 `shell: true`（所有 spawn/execFile 均显式传入 `shell: false`）
 * - 支持直接 argv 数组执行，也支持对测试命令字符串做无 shell 拆分
 * - Windows 环境下如需调用 `.cmd`/`.bat` 或复合命令，自动经由 `cmd.exe /d /s /c` 安全转义执行（仍保持 `shell: false`）
 * - 自动将裸 `node` 映射为当前 `process.execPath`，确保在非标准 PATH 下稳定运行
 */

import { spawn } from 'node:child_process'

const SHELL_META_RE = /[|&;<>`$]|\$\(/
const DEFAULT_MAX_BUFFER = 256 * 1024

/**
 * 将命令字符串拆分为 argv（支持单引号、双引号与反斜杠转义）。
 * 若检测到管道/重定向等 shell 复合操作符，返回 null 交由安全解释器路径处理。
 */
export function tokenizeCommand(command) {
  if (typeof command !== 'string') return null
  const trimmed = command.trim()
  if (!trimmed) return []

  const args = []
  let current = ''
  let quote = null
  let hasToken = false

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[i + 1]
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }

    if (ch === '\'' || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }

    if (ch === '\\' && i + 1 < trimmed.length) {
      current += trimmed[i + 1]
      hasToken = true
      i += 1
      continue
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }

    if (SHELL_META_RE.test(ch)) {
      return null
    }

    current += ch
    hasToken = true
  }

  if (quote) {
    throw new Error(`Unterminated quote in command: ${command}`)
  }

  if (hasToken) {
    args.push(current)
  }

  return args
}

/**
 * Windows cmd.exe 参数安全转义，用于 `cmd.exe /d /s /c`（保持 `shell: false`）。
 */
export function escapeCmdArg(arg) {
  const str = String(arg)
  if (str.length === 0) return '""'
  // 防止控制字符注入
  if (/[\r\n\0]/.test(str)) {
    throw new Error('Command argument contains forbidden control character')
  }
  const escapedQuotes = str.replace(/"/g, '""')
  if (/[\s"&|<>^()%!]/.test(str)) {
    return `"${escapedQuotes}"`
  }
  return escapedQuotes
}

/**
 * 将命令字符串或 argv 数组解析为严格 `shell: false` 的 spawn 调用规范。
 */
export function buildCommandInvocation(command, platform = process.platform) {
  if (Array.isArray(command)) {
    if (command.length === 0) {
      throw new Error('Test command array cannot be empty')
    }
    const [rawBin, ...rawArgs] = command.map((x) => String(x))
    const bin = rawBin === 'node' ? process.execPath : rawBin
    if (platform === 'win32' && !/\.exe$/i.test(bin) && bin !== process.execPath) {
      const joined = [bin, ...rawArgs].map(escapeCmdArg).join(' ')
      return {
        file: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${joined}"`],
        windowsVerbatimArguments: true,
      }
    }
    return {
      file: bin,
      args: rawArgs,
      windowsVerbatimArguments: false,
    }
  }

  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Test command must be a non-empty string or string array')
  }

  const trimmed = command.trim()
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('Test command must be a single line without null/newline characters')
  }

  const tokens = tokenizeCommand(trimmed)
  if (tokens && tokens.length > 0) {
    return buildCommandInvocation(tokens, platform)
  }

  const err = new Error(`Shell metacharacters are forbidden in test_cmd (shell execution disabled): ${trimmed}`)
  err.code = 'E_UNSAFE_TEST_CMD'
  throw err
}

/**
 * 直接执行指定可执行文件（严格 `shell: false`），带超时与输出截断保护。
 */
export function execFileSafe(file, args = [], options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    timeoutMs = 30_000,
    maxBuffer = DEFAULT_MAX_BUFFER,
    signal = null,
    windowsVerbatimArguments = false,
  } = options

  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer = null

    const child = spawn(file, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const terminateChild = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // 进程可能已退出
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 忽略
        }
      }, 300)
      if (typeof killTimer.unref === 'function') killTimer.unref()
    }

    const timeoutHandle = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          terminateChild()
        }, timeoutMs)
      : null
    if (timeoutHandle && typeof timeoutHandle.unref === 'function') {
      timeoutHandle.unref()
    }

    const onAbort = () => {
      aborted = true
      terminateChild()
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (killTimer) clearTimeout(killTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBuffer) {
        stdout += chunk.toString('utf8').slice(0, maxBuffer - stdout.length)
      }
    })

    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxBuffer) {
        stderr += chunk.toString('utf8').slice(0, maxBuffer - stderr.length)
      }
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })

    child.on('close', (exitCode, exitSignal) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode: typeof exitCode === 'number' ? exitCode : -1,
        signal: exitSignal || null,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      })
    })
  })
}

/**
 * 在指定目录安全执行测试命令（自动兼容字符串与数组命令）。
 */
export async function runTestCommand(command, options = {}) {
  const invocation = buildCommandInvocation(command, options.platform || process.platform)
  const mergedEnv = {
    ...process.env,
    ...(options.env || {}),
    CI: process.env.CI || '1',
    NO_COLOR: '1',
    DIFFBITE_SANDBOX: '1',
  }
  // 清理嵌套 node --test 宿主环境变量，防止沙箱内子测试进程误判自身为子 worker 而跳过用例执行
  delete mergedEnv.NODE_TEST_CONTEXT
  delete mergedEnv.NODE_TEST_WORKER_ID

  return execFileSafe(invocation.file, invocation.args, {
    cwd: options.cwd,
    env: mergedEnv,
    timeoutMs: options.timeoutMs ?? 15_000,
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
    signal: options.signal || null,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  })
}
