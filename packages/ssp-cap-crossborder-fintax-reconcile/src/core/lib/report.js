// Node.js report entrypoint: re-exports report_core.js and adds sandbox-confined local disk exportDiagnosticReport.

import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import { resolveSandboxedPath } from '../../lib/sandbox.mjs'
import { VERSION } from './version.js'
import { renderAnomaliesCsv, renderDiagnosticReportHtml, renderDiagnosticReportMd } from './report_core.js'

export * from './report_core.js'

export function resolveExportTarget(exportPath, firstInputPath, dataDir, sandbox = null) {
  const raw = String(exportPath ?? '').trim()
  if (!raw) return null
  const resolveInSandbox = (p) => (
    sandbox
      ? sandbox.resolve(p, { mustExist: false, allowRoot: false })
      : resolveSandboxedPath(dataDir, p, { mustExist: false, allowRoot: false })
  )
  const isDemo = !firstInputPath || /^demo(?::|$)/i.test(firstInputPath)
  const stem = isDemo ? 'ssp_fintax_reconcile' : basename(firstInputPath, extname(firstInputPath))

  if (['auto', 'auto.html', 'html'].includes(raw.toLowerCase())) {
    return resolveInSandbox(`${stem}_税务初筛体检单.html`)
  }
  if (['auto.md', 'md', 'markdown'].includes(raw.toLowerCase())) {
    return resolveInSandbox(`${stem}_税务初筛体检单.md`)
  }
  if (['auto.csv', 'csv'].includes(raw.toLowerCase())) {
    return resolveInSandbox(`${stem}_异常排雷清单.csv`)
  }
  return resolveInSandbox(raw)
}

export function exportDiagnosticReport({
  summaries,
  consolidated,
  coverage,
  exportPath,
  firstInputPath,
  dataDir,
  sandbox = null,
  version = VERSION,
  includeResourceAppendix = false,
}) {
  const target = resolveExportTarget(exportPath, firstInputPath, dataDir, sandbox)
  if (!target) return null
  const suffix = extname(target).toLowerCase()
  if (!['.csv', '.md', '.html'].includes(suffix)) {
    throw Object.assign(new Error('仅支持导出 HTML、Markdown 或 CSV 报告'), { code: 'REPORT_FORMAT_UNSUPPORTED' })
  }
  const options = { summaries, consolidated, coverage, version, includeResourceAppendix }
  const content = suffix === '.csv' ? renderAnomaliesCsv(options)
    : suffix === '.md' ? renderDiagnosticReportMd(options) : renderDiagnosticReportHtml(options)
  try {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch (err) {
    if (err.code === 'EEXIST') throw Object.assign(new Error('导出目标已存在，请使用新文件名'), { code: 'REPORT_ALREADY_EXISTS' })
    throw Object.assign(new Error('无法写入报告，请检查目标文件夹和权限'), { code: 'REPORT_WRITE_FAILED' })
  }
  return target
}
