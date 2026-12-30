/**
 * DiffBite 顶层协调引擎。
 * 统一串联：Diff 解析 → 变异生成 → 沙箱执行 → AI-Slop 审计 → PR Evidence Card 门禁 → 历史趋势落盘。
 */

import { collectChangedLines } from './diff-parser.js'
import { ALL_OPERATOR_IDS, generateMutants } from './mutator.js'
import { evaluateGate, renderMarkdownEvidenceCard } from './report.js'
import { detectTestCommand, runMutationSuite } from './runner.js'
import { auditSlop } from './slop.js'
import { HistoryStore } from './store.js'

export class DiffBiteEngine {
  constructor(options = {}) {
    this.store = options.store || new HistoryStore({ storeDir: options.storeDir })
    this.sandboxBaseDir = options.sandboxBaseDir || null
  }

  /**
   * 仅预览当前 Diff 会生成的候选变异体（不执行测试）。
   */
  async listMutants(options = {}) {
    const collected = await collectChangedLines({
      cwd: options.cwd,
      diff: options.diff,
      baseRef: options.baseRef,
      staged: Boolean(options.staged),
      files: options.files,
      includeTests: false,
      includeUntracked: options.includeUntracked !== false,
      onlySupported: true,
    })

    const mutants = generateMutants(collected.files, {
      maxMutants: options.maxMutants ?? 60,
      operators: options.operators || ALL_OPERATOR_IDS,
    })

    return {
      ok: true,
      cwd: collected.cwd,
      source: collected.source,
      changedFiles: collected.files.map((f) => ({
        file: f.relPath,
        language: f.language,
        changedLines: f.changedLines,
        executableLines: f.executableLines,
      })),
      totalMutants: mutants.length,
      mutants: mutants.map(({ mutatedSource, ...rest }) => rest),
    }
  }

  /**
   * 运行 Diff-Scoped 隔离沙箱变异测试。
   */
  async mutate(options = {}) {
    const startedAt = Date.now()
    const collected = await collectChangedLines({
      cwd: options.cwd,
      diff: options.diff,
      baseRef: options.baseRef,
      staged: Boolean(options.staged),
      files: options.files,
      includeTests: false,
      includeUntracked: options.includeUntracked !== false,
      onlySupported: true,
    })

    const mutants = generateMutants(collected.files, {
      maxMutants: options.maxMutants ?? 60,
      operators: options.operators || ALL_OPERATOR_IDS,
    })

    const testCommand = options.testCommand || detectTestCommand(collected.cwd, collected.files)
    const mutation = await runMutationSuite({
      cwd: collected.cwd,
      mutants,
      testCommand,
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      baselineTimeoutMs: options.baselineTimeoutMs,
      signal: options.signal,
      onProgress: options.onProgress,
      sandboxBaseDir: options.sandboxBaseDir || this.sandboxBaseDir,
    })

    const durationMs = Date.now() - startedAt
    const result = {
      ...mutation,
      source: collected.source,
      changedFiles: collected.files.map((f) => ({
        file: f.relPath,
        language: f.language,
        executableLines: f.executableLines,
      })),
      durationMs,
    }

    if (options.recordHistory !== false) {
      this.store.recordRun({
        kind: 'mutate',
        cwd: collected.cwd,
        verdict: result.ok && result.survived === 0 ? 'PASS' : 'FAIL',
        mutationScore: result.score,
        slopHealthScore: null,
        totalMutants: result.total,
        killed: result.killed,
        survived: result.survived,
        timeout: result.timeout,
        durationMs,
        testCommand: result.testCommand,
        report: { mutation: result },
      })
    }

    return result
  }

  /**
   * 运行 AI-Slop 与假测试静态审计（同时扫描变更源码与测试文件）。
   */
  async auditSlop(options = {}) {
    const startedAt = Date.now()
    const collected = await collectChangedLines({
      cwd: options.cwd,
      diff: options.diff,
      baseRef: options.baseRef,
      staged: Boolean(options.staged),
      files: options.files,
      includeTests: true,
      includeUntracked: options.includeUntracked !== false,
      onlySupported: true,
    })

    const audit = auditSlop(collected.files, { cwd: collected.cwd })
    const durationMs = Date.now() - startedAt
    const result = {
      ...audit,
      cwd: collected.cwd,
      source: collected.source,
      files: collected.files.map((f) => ({
        file: f.relPath,
        language: f.language,
        isTest: f.isTest,
        changedLines: f.changedLines,
      })),
      durationMs,
    }

    if (options.recordHistory !== false) {
      this.store.recordRun({
        kind: 'slop',
        cwd: collected.cwd,
        verdict: (result.bySeverity.high || 0) === 0 ? 'PASS' : 'FAIL',
        mutationScore: null,
        slopHealthScore: result.healthScore,
        totalSlop: result.totalFindings,
        highSlop: result.bySeverity.high || 0,
        durationMs,
        report: { slop: result },
      })
    }

    return result
  }

  /**
   * 执行完整综合门禁（Diff 变异测试 + AI-Slop 审计 + PR Evidence Card）。
   */
  async gate(options = {}) {
    const startedAt = Date.now()
    const [mutation, slop] = await Promise.all([
      this.mutate({ ...options, recordHistory: false }),
      this.auditSlop({ ...options, recordHistory: false }),
    ])

    const gate = evaluateGate({
      mutation,
      slop,
      thresholds: {
        minMutationScore: options.minMutationScore,
        maxHighSlop: options.maxHighSlop,
        maxTotalSlop: options.maxTotalSlop,
        requireBaselinePass: options.requireBaselinePass,
      },
    })

    const durationMs = Date.now() - startedAt
    const report = {
      ok: gate.passed,
      cwd: mutation.cwd,
      durationMs,
      gate,
      mutation,
      slop,
    }
    report.markdown = renderMarkdownEvidenceCard(report)

    if (options.recordHistory !== false) {
      this.store.recordRun({
        kind: 'gate',
        cwd: report.cwd,
        verdict: gate.verdict,
        mutationScore: mutation.score,
        slopHealthScore: slop.healthScore,
        totalMutants: mutation.total,
        killed: mutation.killed,
        survived: mutation.survived,
        timeout: mutation.timeout,
        totalSlop: slop.totalFindings,
        highSlop: slop.bySeverity.high || 0,
        durationMs,
        testCommand: mutation.testCommand,
        report,
      })
    }

    return report
  }

  getHistory(limit = 20) {
    return {
      ok: true,
      trend: this.store.getTrend(limit),
      runs: this.store.listRuns(limit).map(({ report, ...summary }) => summary),
      latestReport: this.store.getLatestRun()?.report || null,
    }
  }
}
