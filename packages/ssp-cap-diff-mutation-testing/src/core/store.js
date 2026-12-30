/**
 * 持久化验证历史账本（~/.diffbite/history.json）。
 * 支持原子写入、最近运行趋势统计以及面向本地 Dashboard 的实时事件发射。
 */

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_STORED_RUNS = 100

export class HistoryStore extends EventEmitter {
  constructor(options = {}) {
    super()
    if (!options.storeDir) throw new Error('HistoryStore requires explicit sandboxed storeDir')
    this.storeDir = options.storeDir
    this.historyFile = join(this.storeDir, 'history.json')
    this._runs = this._load()
  }

  _load() {
    try {
      if (!existsSync(this.historyFile)) return []
      const parsed = JSON.parse(readFileSync(this.historyFile, 'utf8'))
      return Array.isArray(parsed.runs) ? parsed.runs : []
    } catch {
      return []
    }
  }

  _save() {
    try {
      mkdirSync(this.storeDir, { recursive: true })
      const tmp = `${this.historyFile}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, runs: this._runs }, null, 2), 'utf8')
      renameSync(tmp, this.historyFile)
    } catch {
      // 只读环境或临时目录受限时静默降级为内存存储
    }
  }

  recordRun(entry) {
    const item = {
      id: entry.id || `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      kind: entry.kind || 'gate',
      cwd: entry.cwd || process.cwd(),
      verdict: entry.verdict || 'PASS',
      mutationScore: typeof entry.mutationScore === 'number' ? entry.mutationScore : null,
      slopHealthScore: typeof entry.slopHealthScore === 'number' ? entry.slopHealthScore : null,
      totalMutants: entry.totalMutants ?? 0,
      killed: entry.killed ?? 0,
      survived: entry.survived ?? 0,
      timeout: entry.timeout ?? 0,
      totalSlop: entry.totalSlop ?? 0,
      highSlop: entry.highSlop ?? 0,
      durationMs: entry.durationMs ?? 0,
      testCommand: entry.testCommand || null,
      report: entry.report || null,
    }

    this._runs.unshift(item)
    if (this._runs.length > MAX_STORED_RUNS) {
      this._runs.length = MAX_STORED_RUNS
    }
    this._save()
    this.emit('event', { type: 'run_recorded', run: item })
    return item
  }

  listRuns(limit = 20) {
    const cap = Math.max(1, Math.min(MAX_STORED_RUNS, Number(limit) || 20))
    return this._runs.slice(0, cap)
  }

  getLatestRun() {
    return this._runs[0] || null
  }

  getTrend(limit = 20) {
    const recent = this.listRuns(limit)
    const mutationRuns = recent.filter((r) => typeof r.mutationScore === 'number')
    const avgMutationScore = mutationRuns.length > 0
      ? Math.round((mutationRuns.reduce((sum, r) => sum + r.mutationScore, 0) / mutationRuns.length) * 10) / 10
      : null
    const passCount = recent.filter((r) => r.verdict === 'PASS').length
    const passRate = recent.length > 0 ? Math.round((passCount / recent.length) * 1000) / 10 : null

    let delta = null
    if (mutationRuns.length >= 2) {
      delta = Math.round((mutationRuns[0].mutationScore - mutationRuns[1].mutationScore) * 10) / 10
    }

    return {
      totalRuns: this._runs.length,
      recentCount: recent.length,
      avgMutationScore,
      latestScoreDelta: delta,
      passRate,
      points: mutationRuns
        .slice()
        .reverse()
        .map((r) => ({
          id: r.id,
          timestamp: r.timestamp,
          verdict: r.verdict,
          mutationScore: r.mutationScore,
          slopHealthScore: r.slopHealthScore,
        })),
    }
  }
}
