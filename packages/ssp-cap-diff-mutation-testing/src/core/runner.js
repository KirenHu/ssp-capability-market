/**
 * 隔离沙箱变异测试执行引擎。
 *
 * 核心安全与工程保证：
 * - 绝不原地修改用户工作区文件！所有变异体均在独立临时目录沙箱中写入与执行
 * - 复制项目时跳过 .git / coverage / dist 等重型目录，并对 node_modules 采用只读符号链接（兼容 Windows junction）以实现毫秒级启动
 * - 先在干净沙箱运行基线测试（Baseline），只有基线全绿才继续变异测试，杜绝“红基线虚高 100% 变异分”假象
 * - 支持可控并发度（每个并发 worker 拥有独立沙箱互不串扰）与单变异体超时熔断
 * - 为每个 SURVIVED（逃逸）变异体生成精确到 file:line 的可执行修复建议
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runTestCommand } from './exec.js'

const SKIP_COPY_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.diffbite',
  '.tmp-mutants',
  '.mutation_history',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  '.tox',
])

const SYMLINK_DIRS = new Set(['node_modules'])

/**
 * 将工作区复制到隔离临时沙箱目录（node_modules 优先符号链接以加速）。
 */
export function stageWorkspaceSandbox(sourceDir, prefix = 'diffbite-sandbox-', sandboxBaseDir = null) {
  const absSource = resolve(sourceDir)
  const base = sandboxBaseDir ? resolve(sandboxBaseDir) : tmpdir()
  mkdirSync(base, { recursive: true })
  const sandboxDir = mkdtempSync(join(base, prefix))

  const copyRecursive = (src, dst) => {
    const entries = readdirSync(src, { withFileTypes: true })
    for (const entry of entries) {
      const name = entry.name
      if (SKIP_COPY_DIRS.has(name)) continue

      const srcPath = join(src, name)
      const dstPath = join(dst, name)

      if (SYMLINK_DIRS.has(name) && entry.isDirectory()) {
        try {
          symlinkSync(srcPath, dstPath, process.platform === 'win32' ? 'junction' : 'dir')
          continue
        } catch {
          // 符号链接不可用时降级为普通目录复制
        }
      }

      if (entry.isSymbolicLink()) {
        try {
          const stat = lstatSync(srcPath)
          if (stat.isSymbolicLink()) continue
        } catch {
          continue
        }
      }

      if (entry.isDirectory()) {
        mkdirSync(dstPath, { recursive: true })
        copyRecursive(srcPath, dstPath)
      } else if (entry.isFile()) {
        copyFileSync(srcPath, dstPath)
      }
    }
  }

  copyRecursive(absSource, sandboxDir)
  return sandboxDir
}

/**
 * 自动探测当前项目的默认测试命令。
 */
export function detectTestCommand(cwd, changedFiles = []) {
  const absCwd = resolve(cwd)
  const pkgPath = join(absCwd, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const testScript = pkg && pkg.scripts && typeof pkg.scripts.test === 'string'
        ? pkg.scripts.test.trim()
        : ''
      if (testScript && !/no test specified/i.test(testScript)) {
        // 若直接是 `node --test` 等裸 node 命令，直接执行避免 npm 额外开销且精准绑定当前 node 运行时
        if (/^node\s+--test\b/.test(testScript) && !/[|&;<>`$]/.test(testScript)) {
          return testScript
        }
        return 'npm test'
      }
    } catch {
      // 忽略损坏的 package.json
    }
  }

  const hasPythonTargets = changedFiles.some((f) => f.language === 'python')
  const hasPyProject = existsSync(join(absCwd, 'pyproject.toml')) || existsSync(join(absCwd, 'pytest.ini'))
  if (hasPythonTargets || hasPyProject) {
    return 'pytest -q'
  }

  return 'node --test'
}

/**
 * 针对逃逸（SURVIVED）变异体生成精确、可执行的补测建议。
 */
export function buildSurvivedFixHint(mutant) {
  switch (mutant.operator) {
    case 'boundary_flip':
      return `Add a boundary test right at the threshold on ${mutant.file}:${mutant.line} (${mutant.originalToken} vs ${mutant.replacementToken}) where equality changes the outcome.`
    case 'equality_flip':
      return `Add both matching and non-matching assertions exercising ${mutant.file}:${mutant.line} so flipping ${mutant.originalToken} to ${mutant.replacementToken} fails the suite.`
    case 'logical_flip':
      return `Add branch-combination tests (true/false and false/true inputs) for ${mutant.file}:${mutant.line} to distinguish ${mutant.originalToken} from ${mutant.replacementToken}.`
    case 'boolean_flip':
      return `Assert the exact boolean behavior controlled by \`${mutant.originalToken}\` at ${mutant.file}:${mutant.line}.`
    case 'arithmetic_flip':
      return `Assert exact computed numeric outputs (not just truthiness or non-zero inputs like 0/1) covering ${mutant.file}:${mutant.line}.`
    case 'return_mutation':
      return `Assert the concrete return value or early-exit side effect of ${mutant.file}:${mutant.line}.`
    case 'guard_inversion':
      return `Cover both the taken and skipped branches of the guard at ${mutant.file}:${mutant.line} and assert observable effects.`
    case 'nullish_fallback':
      return `Test falsy-but-defined values (0, "", false) vs null/undefined at ${mutant.file}:${mutant.line} so \`${mutant.originalToken}\` cannot be weakened to \`${mutant.replacementToken}\`.`
    default:
      return `Add a focused unit test asserting the behavior on ${mutant.file}:${mutant.line} so mutating \`${mutant.originalLine}\` fails.`
  }
}

function summarizeTestFailure(stdout, stderr) {
  const combined = `${stderr || ''}\n${stdout || ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const interesting = combined.find((l) => /AssertionError|FAIL|Error:|not ok|AssertionError|FAILED/i.test(l))
  return (interesting || combined[0] || 'Test suite failed').slice(0, 220)
}

/**
 * 在完全隔离的临时沙箱中运行基线测试与所有候选变异体。
 */
export async function runMutationSuite(options = {}) {
  const {
    cwd = process.cwd(),
    mutants = [],
    testCommand = null,
    concurrency = null,
    timeoutMs = null,
    baselineTimeoutMs = 30_000,
    signal = null,
    onProgress = null,
    sandboxBaseDir = null,
  } = options

  const startedAt = Date.now()
  const absCwd = resolve(cwd)
  const resolvedCommand = testCommand || detectTestCommand(absCwd)

  if (!Array.isArray(mutants) || mutants.length === 0) {
    return {
      ok: true,
      cwd: absCwd,
      testCommand: resolvedCommand,
      baseline: {
        ok: true,
        skipped: true,
        exitCode: 0,
        durationMs: 0,
        summary: 'No executable mutants generated for the target diff.',
      },
      total: 0,
      killed: 0,
      survived: 0,
      timeout: 0,
      score: 100,
      totalDurationMs: Date.now() - startedAt,
      results: [],
      survivedHints: [],
    }
  }

  // 1. 阶段一：干净沙箱基线验证
  let baselineSandbox = null
  let baselineResult
  try {
    baselineSandbox = stageWorkspaceSandbox(absCwd, 'diffbite-base-', sandboxBaseDir)
    const res = await runTestCommand(resolvedCommand, {
      cwd: baselineSandbox,
      timeoutMs: baselineTimeoutMs,
      signal,
    })
    baselineResult = {
      ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
      skipped: false,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      summary: res.exitCode === 0
        ? `Baseline test suite passed in ${res.durationMs}ms.`
        : summarizeTestFailure(res.stdout, res.stderr),
      stdout: res.stdout.slice(0, 4000),
      stderr: res.stderr.slice(0, 4000),
    }
  } finally {
    if (baselineSandbox) {
      rmSync(baselineSandbox, { recursive: true, force: true })
    }
  }

  if (!baselineResult.ok) {
    return {
      ok: false,
      cwd: absCwd,
      testCommand: resolvedCommand,
      baseline: baselineResult,
      total: mutants.length,
      killed: 0,
      survived: 0,
      timeout: 0,
      score: 0,
      totalDurationMs: Date.now() - startedAt,
      results: [],
      survivedHints: [],
      error: `Baseline tests failed before mutation testing: ${baselineResult.summary}`,
    }
  }

  // 2. 阶段二：并发隔离沙箱执行所有变异体
  const cpuCap = Math.max(1, Math.min(4, (cpus().length || 2) - 1))
  const workerCount = Math.max(
    1,
    Math.min(mutants.length, Number.isInteger(concurrency) && concurrency > 0 ? concurrency : cpuCap),
  )
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : Math.max(4_000, Math.min(30_000, baselineResult.durationMs * 5 + 2_000))

  // 预读每个被变异文件的原始字节，以便沙箱 slot 毫秒级恢复
  const originalContents = new Map()
  for (const mutant of mutants) {
    if (!originalContents.has(mutant.file)) {
      originalContents.set(mutant.file, readFileSync(resolve(absCwd, mutant.file)))
    }
  }

  const workerSandboxes = []
  const orderedResults = new Array(mutants.length)
  let nextIndex = 0
  let completedCount = 0

  try {
    for (let w = 0; w < workerCount; w += 1) {
      workerSandboxes.push(stageWorkspaceSandbox(absCwd, `diffbite-w${w}-`, sandboxBaseDir))
    }

    const runWorker = async (sandboxDir) => {
      while (true) {
        if (signal && signal.aborted) break
        const idx = nextIndex
        if (idx >= mutants.length) break
        nextIndex += 1

        const mutant = mutants[idx]
        const targetFile = resolve(sandboxDir, mutant.file)
        mkdirSync(dirname(targetFile), { recursive: true })

        let runRes
        try {
          writeFileSync(targetFile, mutant.mutatedSource, 'utf8')
          runRes = await runTestCommand(resolvedCommand, {
            cwd: sandboxDir,
            timeoutMs: effectiveTimeoutMs,
            signal,
          })
        } finally {
          // 精确还原该沙箱 slot 文件字节，保持同一 worker 后续变异完全纯净
          const origBytes = originalContents.get(mutant.file)
          if (origBytes !== undefined) {
            writeFileSync(targetFile, origBytes)
          }
        }

        let status
        if (runRes.timedOut) {
          status = 'TIMEOUT'
        } else if (runRes.exitCode === 0) {
          status = 'SURVIVED'
        } else {
          status = 'KILLED'
        }

        const record = {
          id: mutant.id,
          file: mutant.file,
          line: mutant.line,
          column: mutant.column,
          language: mutant.language,
          operator: mutant.operator,
          operatorLabel: mutant.operatorLabel,
          description: mutant.description,
          originalLine: mutant.originalLine,
          mutatedLine: mutant.mutatedLine,
          status,
          exitCode: runRes.exitCode,
          durationMs: runRes.durationMs,
          failureSnippet: status === 'KILLED' ? summarizeTestFailure(runRes.stdout, runRes.stderr) : null,
          fixHint: status === 'SURVIVED' ? buildSurvivedFixHint(mutant) : null,
        }

        orderedResults[idx] = record
        completedCount += 1
        if (typeof onProgress === 'function') {
          onProgress({ completed: completedCount, total: mutants.length, result: record })
        }
      }
    }

    await Promise.all(workerSandboxes.map((dir) => runWorker(dir)))
  } finally {
    for (const dir of workerSandboxes) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 忽略清理次生异常
      }
    }
  }

  const results = orderedResults.filter(Boolean)
  const killed = results.filter((r) => r.status === 'KILLED').length
  const survived = results.filter((r) => r.status === 'SURVIVED').length
  const timeout = results.filter((r) => r.status === 'TIMEOUT').length
  const total = results.length
  const detected = killed + timeout
  const score = total === 0 ? 100 : Math.round((detected / total) * 1000) / 10

  const survivedHints = results
    .filter((r) => r.status === 'SURVIVED')
    .map((r) => ({
      id: r.id,
      file: r.file,
      line: r.line,
      operator: r.operator,
      originalLine: r.originalLine,
      mutatedLine: r.mutatedLine,
      hint: r.fixHint,
    }))

  return {
    ok: true,
    cwd: absCwd,
    testCommand: resolvedCommand,
    baseline: baselineResult,
    total,
    killed,
    survived,
    timeout,
    score,
    concurrency: workerCount,
    perMutantTimeoutMs: effectiveTimeoutMs,
    totalDurationMs: Date.now() - startedAt,
    results,
    survivedHints,
  }
}
