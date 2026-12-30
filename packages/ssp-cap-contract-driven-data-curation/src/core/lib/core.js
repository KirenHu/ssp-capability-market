// lib/core.js — project operations shared by the tools and the slash commands.
//
// A project is (read-only sources) + (one workspace SQLite). Everything the
// tool may change — pins, exporters, submissions, decisions, ledger, the
// curated tables — lives in .curation/project.sqlite. Every mutating step
// re-checks the immutable-source manifest and the pin seal first.
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { adjudicate, summarize } from './adjudicate.js'
import { isCommand, isSelectBatchSpec, resolveAdjudication } from './strategies.js'
import { CONTRACT_VERSION, fieldNames } from './contract.js'
import {
  applyCuration, applyCurationInTx, WRITE_FAILED, loadCurated, readCuratedSafe, resolveRecordIds, sameCell,
} from './delivery.js'
import { backendNames, listExporters, resolveExporter, runExporter } from './exporters.js'
import { buildManifest, verifyManifest } from './manifest.js'
import { buildPack } from './pack.js'
import { runQuery } from './query.js'
import {
  activeTables, applyPinRules, buildAggregate, pickTable, pinHash, PIN_VERSION, validatePin,
} from './pin.js'
import { compileDecisionRule } from './pin-rules.js'
import { loadSubmissionRows } from './intake.js'
import { createFfiRegistryFromDefinitions } from './ffi-loader.js'
import {
  createStore, decodeDecision, insertDecisionsTx, insertLedgerTx, insertRunTx, writeAppliedTx,
} from './store.js'
import { backupDb, openDb, quoteIdent, STATE_SCHEMA_VERSION, withTransaction } from './db.js'
import { readLock, withProjectLock } from './lock.js'
import { atomicWrite, ensureDir, newRunId, nowIso, resolveInside, toPosix, writeJson } from './util.js'

const tail = (s, n = 2000) => (s ? String(s).slice(-n) : '')
const pkg = createRequire(import.meta.url)('../../../package.json')

export const storeFor = (cwd, stateDir) => createStore(cwd, stateDir)

function parseJsonSafe(text, fallback = null) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/**
 * Run one mutating operation under the project lock.
 *
 * Lock contention is an ordinary outcome for the caller (another session is
 * working on this project), so it comes back as `{ ok:false, locked:true }`
 * instead of an exception — tools render it, scripts can retry.
 */
async function locked(store, op, fn, options) {
  try {
    return await withProjectLock(store, op, fn, options)
  } catch (e) {
    if (e?.code === 'CURATION_LOCKED') return { ok: false, locked: true, error: e.message }
    throw e
  }
}

/**
 * Collect gate blockers from already-read state. Shared by the read-write
 * loadGates path and the strictly read-only restore dryRun path so both apply
 * the same checks (manifest drift, pin seal/hash/version, record sources).
 */
async function collectGateProblems(store, { manifest, pin, recordHash = null, seal = null, full = false }) {
  const problems = []
  if (!manifest) problems.push('尚未建立源基线：请先运行 curation_init')
  if (!pin) {
    problems.push('尚未冻结项目 pin：请先运行 curation_pin')
  } else if (!seal) {
    problems.push('pin 缺少封印（pin.sha256）：请重新签署 curation_pin')
  } else {
    const actual = pinHash(pin)
    if (seal !== actual) problems.push('pin 封印与工作区存储不一致：pin 被手工改动，请重新签署 curation_pin')
    if (recordHash !== actual) problems.push('工作区中的 pin 哈希与内容不一致：请重新签署 curation_pin')
    if (pin.version !== PIN_VERSION) problems.push(`pin 版本过旧（v${pin.version}，当前 v${PIN_VERSION}）：请重新签署 curation_pin`)
    for (const t of pin.tables ?? []) {
      const sourceProblem = checkRecordSource(store, { table: t.table, records: t.records })
      if (sourceProblem) problems.push(sourceProblem)
    }
  }

  let manifestCheck = null
  if (manifest) {
    manifestCheck = await verifyManifest(store.cwd, manifest, { reuse: full ? null : manifest })
    if (!manifestCheck.ok) {
      const parts = []
      if (manifestCheck.changed.length) parts.push(`内容变化 ${manifestCheck.changed.length} 个`)
      if (manifestCheck.missing.length) parts.push(`缺失 ${manifestCheck.missing.length} 个`)
      if (manifestCheck.added.length) parts.push(`新增 ${manifestCheck.added.length} 个`)
      problems.push(`源基线漂移（${parts.join('，')}）：立即停止写入并保留现场`)
    }
  }
  return { manifestCheck, problems }
}

/** Read the source baseline and the stored aggregate pin; collect blockers. */
export async function loadGates(store, { full = false } = {}) {
  const manifest = await store.readManifest()
  const record = await store.readPinRecord()
  const pin = record?.pin ?? null
  const seal = await store.readPinSeal()
  const { manifestCheck, problems } = await collectGateProblems(store, {
    manifest, pin, recordHash: record?.hash ?? null, seal, full,
  })
  return { manifest, pin, record, manifestCheck, problems }
}

/** The read-only record source must never be the workspace database itself. */
function checkRecordSource(store, table) {
  if (table?.records?.kind !== 'db') return null
  try {
    if (resolveInside(store.cwd, table.records.db) === store.dbPath) {
      return `表 ${table.table} 的记录源不能是工作区数据库本身：只读源与可写工作区必须分开`
    }
  } catch (e) {
    return e.message
  }
  return null
}

async function requireGates(store) {
  const gates = await loadGates(store)
  if (gates.problems.length) {
    return { ok: false, error: gates.problems.join('；'), problems: gates.problems, ...gates }
  }
  return { ok: true, ...gates }
}

/** Resolve one table's effective config and its latest stored table_pin row. */
async function tableContext(store, pin, tableId) {
  const picked = pickTable(pin, tableId)
  if (picked.error) return { error: picked.error }
  const row = await store.readTablePin(picked.table.table)
  if (!row) return { error: `表 ${picked.table.table} 还没有 pin 记录：请重新签署 curation_pin` }
  return { table: picked.table, tablePin: row, config: row.config }
}

export async function doInit(args) {
  const store = storeFor(args.cwd, args.stateDir)
  return locked(store, 'init', () => doInitLocked(store, args))
}

function canonicalSourceList(sources) {
  return JSON.stringify([...new Set(sources.map((s) => toPosix(String(s)).replace(/\/+$/, '')))].sort())
}

function sourceWarnings(cwd, sources, exclude) {
  const warnings = []
  for (const src of sources) {
    const abs = resolveInside(cwd, src)
    const sourceRel = toPosix(relative(cwd, abs))
    const sourceContainsWorkspace = sourceRel === '' || exclude[0] === sourceRel || exclude[0].startsWith(`${sourceRel}/`)
    const workspaceContainsSource = sourceRel.startsWith(`${exclude[0]}/`)
    if (sourceContainsWorkspace || workspaceContainsSource) {
      warnings.push(`sources 包含工作区目录 ${exclude[0]}，已从基线排除`)
    }
  }
  return warnings
}

async function doInitLocked(store, { cwd, sources, force = false, tables = [], refresh = false }) {
  const refreshing = refresh === true
  if (refreshing && force) {
    return { ok: false, error: 'refresh 与 force 不能同时使用：refresh 只接受新增源文件，force 才重建基线' }
  }
  if (!refreshing && (!Array.isArray(sources) || sources.length === 0)) return { ok: false, error: 'sources 必须是非空数组' }
  if (!Array.isArray(tables)) return { ok: false, error: 'tables 必须是数组（可预告要登记的表名）' }
  for (const t of tables) {
    if (typeof t !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(t)) {
      return { ok: false, error: `预告表名不合法：${t}` }
    }
  }
  const existing = await store.readManifest()
  if (existing && !force && !refreshing) {
    return { ok: false, error: '源基线已存在。确需重建基线请传 force:true（旧基线与已裁定结果将不可信）；只想把新增源文件纳入基线请传 refresh:true' }
  }
  let exclude = [toPosix(relative(cwd, store.dir))]
  let effectiveSources = sources
  if (refreshing) {
    if (!existing) return { ok: false, error: '尚未建立源基线：refresh 需要已有基线，首次建项目请不带 refresh' }
    const baseSources = Array.isArray(existing.sources) ? existing.sources : []
    if (Array.isArray(sources) && sources.length > 0 && canonicalSourceList(sources) !== canonicalSourceList(baseSources)) {
      return {
        ok: false,
        error: 'refresh 只接受新增源文件：sources 与已有基线不一致。更换源目录或路径请用 force:true 重建基线',
        existingSources: baseSources,
        passedSources: sources,
      }
    }
    if (Array.isArray(existing.exclude) && existing.exclude.length) exclude = existing.exclude
    effectiveSources = baseSources
    const diff = await verifyManifest(cwd, existing, { reuse: existing })
    if (diff.missing.length || diff.changed.length) {
      return {
        ok: false,
        error: `refresh 只接受新增源文件：发现 ${diff.changed.length} 个变更、${diff.missing.length} 个缺失（另有 ${diff.added.length} 个新增）`,
        missing: diff.missing,
        changed: diff.changed,
        added: diff.added,
      }
    }
    const warnings = sourceWarnings(cwd, effectiveSources, exclude)
    const manifest = await buildManifest(cwd, effectiveSources, { exclude, reuse: existing })
    await store.writeManifest(manifest)
    if (tables.length) {
      await store.withDb((db) => {
        const at = nowIso()
        for (const t of tables) {
          db.prepare(`INSERT INTO table_registry (table_id, delivery_table, purpose, status, created_at, updated_at)
            VALUES (?, ?, NULL, 'active', ?, ?)
            ON CONFLICT(table_id) DO NOTHING`).run(t, t, at, at)
        }
      })
    }
    return {
      ok: true,
      refresh: true,
      added: diff.added,
      files: manifest.entries.length,
      sha256: manifest.sha256,
      sources: manifest.sources,
      tables,
      excluded: exclude,
      warnings,
      stateDir: store.dir,
      workspace: store.dbPath,
    }
  }
  const warnings = sourceWarnings(cwd, effectiveSources, exclude)
  const manifest = await buildManifest(cwd, effectiveSources, { exclude })
  await store.writeManifest(manifest)
  await store.withDb((db) => {
    const at = nowIso()
    db.prepare(`INSERT INTO project (id, name, description, created_at, updated_at) VALUES (1, NULL, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`).run(at, at)
    for (const t of tables) {
      db.prepare(`INSERT INTO table_registry (table_id, delivery_table, purpose, status, created_at, updated_at)
        VALUES (?, ?, NULL, 'active', ?, ?)
        ON CONFLICT(table_id) DO NOTHING`).run(t, t, at, at)
    }
  })
  return {
    ok: true,
    files: manifest.entries.length,
    sha256: manifest.sha256,
    sources: manifest.sources,
    tables,
    excluded: exclude,
    warnings,
    stateDir: store.dir,
    workspace: store.dbPath,
  }
}

export async function doPin(args) {
  const store = storeFor(args.cwd, args.stateDir)
  if (args.dryRun) return doPinLocked(store, args)
  return locked(store, 'pin', () => doPinLocked(store, args))
}

/** Build a new pin body from the currently signed pin, changing only tables[].records.values. */
async function preparePinAmend(store, amend) {
  if (amend === null || typeof amend !== 'object' || Array.isArray(amend)) {
    return { ok: false, error: 'amend 必须是对象：{ add?: [...], remove?: [...] }' }
  }
  const unknownKeys = Object.keys(amend).filter((k) => k !== 'add' && k !== 'remove' && k !== 'table')
  if (unknownKeys.length) return { ok: false, error: `amend 只支持 add、remove 与 table，收到未知键：${unknownKeys.join(', ')}` }
  if (amend.table !== undefined && amend.table !== null && (typeof amend.table !== 'string' || amend.table.trim() === '')) {
    return { ok: false, error: 'amend.table 必须是非空字符串（限定只修订哪张 active 表；省略则作用于全部 active 表）' }
  }
  const adds = amend.add ?? []
  const removes = amend.remove ?? []
  if (!Array.isArray(adds) || !Array.isArray(removes)) return { ok: false, error: 'amend.add 与 amend.remove 必须是数组' }
  const clean = (list, name) => {
    const out = []
    for (const k of list) {
      if (typeof k !== 'string' && typeof k !== 'number') return { error: `amend.${name} 的记录键必须是字符串或数字：${JSON.stringify(k)}` }
      const s = String(k)
      if (s.trim() === '') return { error: `amend.${name} 的记录键不能为空` }
      out.push(s)
    }
    return { out }
  }
  const a = clean(adds, 'add')
  if (a.error) return { ok: false, error: a.error }
  const r = clean(removes, 'remove')
  if (r.error) return { ok: false, error: r.error }
  const addKeys = [...new Set(a.out)]
  const removeSet = new Set(r.out)
  if (addKeys.length === 0 && removeSet.size === 0) return { ok: false, error: 'amend 至少需要 add 或 remove 一项' }
  const overlap = addKeys.filter((k) => removeSet.has(k))
  if (overlap.length) return { ok: false, error: `amend 的 add 与 remove 包含同一记录：${overlap.join(', ')}` }
  const record = await store.readPinRecord()
  if (!record?.pin) return { ok: false, error: 'amend 需要已签署的 pin 作为底稿：当前项目还没有 pin' }
  const base = JSON.parse(JSON.stringify(record.pin))
  delete base.registry
  const tables = Array.isArray(base.tables) ? base.tables : []
  const active = tables.filter((t) => (t.status ?? 'active') === 'active')
  if (active.length === 0) return { ok: false, error: '当前 pin 没有 active 表可修订' }
  const requestedTable = typeof amend.table === 'string' ? amend.table.trim() : null
  const targets = requestedTable ? active.filter((t) => t.table === requestedTable) : active
  if (requestedTable && targets.length === 0) {
    return { ok: false, error: `amend.table 指定的表不在当前 active 表中：${requestedTable}（active：${active.map((t) => t.table).join(', ')}）` }
  }
  let added = 0
  let unchangedAdds = 0
  let removed = 0
  const perTable = []
  const removedAnywhere = new Set()
  for (const t of targets) {
    const rec = t.records
    if (!rec || rec.kind !== 'list' || !Array.isArray(rec.values)) {
      return { ok: false, error: `表 ${t.table} 的记录集不是显式列表（records.kind="list"）：amend 只支持列表型记录集` }
    }
    const before = rec.values.map(String)
    const present = new Set(before)
    const removedHere = before.filter((k) => removeSet.has(k))
    for (const k of removedHere) removedAnywhere.add(k)
    const addedHere = addKeys.filter((k) => !present.has(k))
    const next = before.filter((k) => !removeSet.has(k))
    for (const k of addedHere) next.push(k)
    rec.values = next
    added += addedHere.length
    removed += removedHere.length
    unchangedAdds += addKeys.length - addedHere.length
    perTable.push({ table: t.table, added: addedHere.length, removed: removedHere.length, unchangedAdds: addKeys.length - addedHere.length })
  }
  // A remove key must exist somewhere it was asked to act on; absent from a
  // particular table is fine (multi-table projects can have different record sets).
  const missingRemove = [...removeSet].filter((k) => !removedAnywhere.has(k))
  if (missingRemove.length) {
    const scope = requestedTable ? `表 ${requestedTable} 中` : '任何 active 表中'
    return { ok: false, error: `amend.remove 中的记录不在当前 pin（${scope}）：${missingRemove.join(', ')}` }
  }
  return {
    ok: true,
    pin: base,
    info: {
      added,
      removed,
      unchangedAdds,
      add: addKeys,
      remove: [...removeSet],
      tables: targets.map((t) => t.table),
      perTable,
      beforePinId: record.id,
      beforeHash: record.hash,
    },
  }
}

async function doPinLocked(store, { cwd, pin, draftPath = null, force = false, dryRun = false, reason = null, ffi: ffiDefs, amend = null }) {
  let amendInfo = null
  if (amend !== null && amend !== undefined) {
    if (pin || draftPath) return { ok: false, error: 'amend 与 pin/draftPath 不能同时使用：amend 自动以当前已签署 pin 为底，只改记录集' }
    if (force) return { ok: false, error: 'amend 自带重签语义，不需要也不接受 force；如要整份重写 pin 请改用 pin + force + reason' }
    if (ffiDefs) return { ok: false, error: 'amend 原样保留现有 pin 规则，不接受 ffi 参数' }
    const prepared = await preparePinAmend(store, amend)
    if (!prepared.ok) return prepared
    pin = prepared.pin
    amendInfo = prepared.info
  }
  if (!pin && draftPath) {
    try {
      pin = JSON.parse(await fs.readFile(resolveInside(cwd, draftPath), 'utf8'))
    } catch (e) {
      return { ok: false, error: `读取 pin 草稿失败：${e.message}` }
    }
  }
  if (!pin) return { ok: false, error: '缺少 pin：请传 pin 对象或 curation_pin_draft 生成的 draftPath' }
  // Merge FFI module definitions from the tool parameter into pin.rules.ffi.
  // The pin becomes self-contained: compare/verify can reload bindings later.
  if (ffiDefs && typeof ffiDefs === 'object' && !Array.isArray(ffiDefs)) {
    const pinWithFfi = { ...pin }
    pinWithFfi.rules = { ...pin.rules }
    const existing = Array.isArray(pin.rules?.ffi) ? pin.rules.ffi : []
    const defs = Object.entries(ffiDefs).map(([id, def]) => ({
      id,
      module: def.module,
      export: def.export,
      arity: def.arity,
    }))
    pinWithFfi.rules.ffi = [...existing, ...defs]
    pin = pinWithFfi
  }
  // Load FFI bindings from module definitions (if provided). The registry is
  // fixed at compile time; rules can only call bindings listed in the manifest.
  const ffi = await createFfiRegistryFromDefinitions(ffiDefs, cwd)
  let check = validatePin(pin, { ffi })
  if (!check.ok) return { ok: false, error: 'pin 校验失败', errors: check.errors }
  const applied = await applyPinRules(check)
  if (!applied.ok) return { ok: false, error: 'pin 规则校验失败', errors: applied.errors }
  check = applied.check

  const warnings = []
  let recordCount = null
  try {
    recordCount = (await resolveRecordIds(cwd, check.tables[0]?.effective)).length
  } catch (e) {
    warnings.push(`记录集暂时无法解析：${e.message}`)
  }

  // dryRun and signing must hash exactly the same aggregate (raw declarations
  // + registry snapshot), otherwise the pre-sign hash can never equal the seal.
  const aggregate = buildAggregate({
    project: check.pin.project,
    defaults: check.defaults,
    tables: check.tables.map((t) => t.declared),
    registry: check.tables.map((t) => ({ tableId: t.tableId, deliveryTable: t.tableId, status: t.status })),
    rules: check.pin.rules,
  })
  const hash = pinHash(aggregate)

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      version: PIN_VERSION,
      hash,
      hashKind: 'aggregate',
      declaredHash: pinHash(check.pin),
      project: aggregate.project,
      tables: check.tables.map((t) => ({
        table: t.tableId,
        status: t.status,
        fields: fieldNames(t.effective),
        channels: t.effective.channels.map((c) => c.name),
        hash: t.effectiveHash,
      })),
      records: recordCount,
      warnings,
      ...(amendInfo ? { amended: amendInfo } : {}),
      pin: aggregate,
    }
  }

  if (!(await store.readManifest())) return { ok: false, error: '尚未建立源基线：请先运行 curation_init' }
  const existing = await store.readPinRecord()
  if (existing && !force && !amendInfo) {
    return { ok: false, error: 'pin 已签署。确需重签请传 force:true（已裁定结果需全部重新比对）' }
  }
  if (force && !(typeof reason === 'string' && reason.trim())) {
    return { ok: false, error: 'force 重签必须提供 reason：说明为什么重签（会写入项目事件，供审计）' }
  }

  const registry = await store.listTables()
  const registered = new Set(registry.map((r) => r.tableId))
  const declared = new Set(check.tables.map((t) => t.tableId))
  const omitted = [...registered].filter((id) => !declared.has(id))
  if (omitted.length) {
    return { ok: false, error: `pin 输入省略了已登记的表：${omitted.join(', ')}。请显式保留（status active）或退役（status retired），不得静默删除` }
  }

  const pinId = `pin-${Date.now().toString(36)}-${newRunId().slice(-6)}`
  if (amendInfo) {
    warnings.push(`pin 已按 amend 修订：记录集新增 ${amendInfo.added}、移除 ${amendInfo.removed}，其余配置原样保留；已裁定结果与 ledger 保留，请重新 curation_compare 使比对对齐新 pin`)
  }
  await store.writePin({
    pin: aggregate, pinId, hash, tables: check.tables, project: aggregate.project,
    reason: reason?.trim() || (amendInfo ? `amend 记录集 +${amendInfo.added} / -${amendInfo.removed}` : null),
  })
  return {
    ok: true,
    version: PIN_VERSION,
    pinId,
    hash,
    project: check.pin.project,
    tables: check.tables.map((t) => ({
      table: t.tableId,
      status: t.status,
      fields: fieldNames(t.effective),
      channels: t.effective.channels.map((c) => c.name),
      hash: t.effectiveHash,
    })),
    records: recordCount,
    warnings,
    ...(amendInfo ? { amended: amendInfo } : {}),
    stateDir: store.dir,
    workspace: store.dbPath,
  }
}

export async function doSubmit(args) {
  const store = storeFor(args.cwd, args.stateDir)
  let input = args
  if (args.from) {
    if (args.records) return { ok: false, error: 'from 与 records 二选一：批量文件用 from，聊天内联用 records' }
    const loaded = await loadSubmissionRows(args.cwd, args.from, { key: args.key })
    if (!loaded.ok) return loaded
    input = { ...args, records: loaded.records }
  }
  const result = await locked(store, 'submit', () => doSubmitLocked(store, input))
  if (args.from && result.ok) result.from = args.from
  return result
}

async function doSubmitLocked(store, { channel, batch, records, meta, table }) {
  const gates = await requireGates(store)
  if (!gates.ok) return gates
  const ctx = await tableContext(store, gates.pin, table)
  if (ctx.error) return { ok: false, error: ctx.error }
  const config = ctx.config
  if (!batch) return { ok: false, error: 'batch 必填（批次号，例如 B001）' }
  if (!config.channels.some((c) => c.name === channel)) {
    return { ok: false, error: `未声明的通道：${channel}（表 ${ctx.table.table} 通道：${config.channels.map((c) => c.name).join(', ')}）` }
  }
  if (!Array.isArray(records) || records.length === 0) return { ok: false, error: 'records 必须是非空数组' }

  const known = new Set(fieldNames(config))
  const unknownFields = new Set()
  const badRecords = []
  const clean = []
  const tableMismatch = new Set()
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') { badRecords.push('记录不是对象'); continue }
    const id = rec.record_id ?? rec.record ?? rec.id
    if (id === undefined || id === null || String(id) === '') { badRecords.push('记录缺少 record_id'); continue }
    if (rec.table !== undefined && rec.table !== null && String(rec.table) !== ctx.table.table) tableMismatch.add(String(rec.table))
    const status = rec.status ?? 'valid'
    if (!['valid', 'uncertain', 'invalid'].includes(status)) {
      badRecords.push(`${id}: status 只能是 valid/uncertain/invalid`)
      continue
    }
    const values = {}
    for (const [k, v] of Object.entries(rec.values ?? {})) {
      if (!known.has(k)) { unknownFields.add(k); continue }
      values[k] = v === null || v === undefined ? '' : String(v)
    }
    const evidence = {}
    for (const [k, v] of Object.entries(rec.evidence ?? {})) {
      if (!known.has(k) || !v || typeof v !== 'object') continue
      evidence[k] = {
        page: v.page === undefined || v.page === null ? null : Number(v.page),
        quote: v.quote === undefined || v.quote === null ? null : String(v.quote).slice(0, 500),
      }
    }
    clean.push({ record_id: String(id), status, values, evidence })
  }
  if (unknownFields.size) {
    return { ok: false, error: `提交中出现契约未声明的字段：${[...unknownFields].join(', ')}（拒绝整批，避免静默丢数据）` }
  }
  if (badRecords.length) {
    return { ok: false, error: '记录结构不合法，拒绝整批', errors: badRecords.slice(0, 20) }
  }
  const seenIds = new Set()
  const duplicateIds = new Set()
  for (const rec of clean) {
    if (seenIds.has(rec.record_id)) duplicateIds.add(rec.record_id)
    seenIds.add(rec.record_id)
  }
  if (duplicateIds.size) {
    return { ok: false, error: `批次内重复记录：${[...duplicateIds].join(', ')}（同一批每个记录键只能出现一次）` }
  }
  if (tableMismatch.size) {
    const hinted = [...tableMismatch][0]
    return {
      ok: false,
      error: `提交行的 table（${[...tableMismatch].join(', ')}）与目标表（${ctx.table.table}）不一致：行内 table 只用于校验、不参与路由；若这些记录属于那张表，请改传 table:"${hinted}"`,
    }
  }
  const count = await store.insertSubmissions({
    tableId: ctx.table.table, channel, batch, records: clean, notes: meta?.notes ?? null,
  })
  return { ok: true, table: ctx.table.table, channel, batch, records: count, storedIn: store.dbPath }
}

/** Compare every cell across channels and record one decision per cell. */
export async function doCompare(args) {
  const store = storeFor(args.cwd, args.stateDir)
  return locked(store, 'compare', () => doCompareLocked(store, args))
}

async function doCompareLocked(store, { cwd, records, fields, scope = 'auto', table, full = false }) {
  const gates = await requireGates(store)
  if (!gates.ok) return gates
  const ctx = await tableContext(store, gates.pin, table)
  if (ctx.error) return { ok: false, error: ctx.error }
  const config = ctx.config
  const tableId = ctx.table.table

  const allRecordIds = await resolveRecordIds(cwd, config)
  let recordIds = allRecordIds
  if (Array.isArray(records) && records.length) {
    const known = new Set(allRecordIds)
    const unknown = records.filter((r) => !known.has(String(r)))
    if (unknown.length) return { ok: false, error: `记录不在契约记录集中：${unknown.slice(0, 10).join(', ')}` }
    recordIds = records.map(String)
  }
  if (Array.isArray(fields) && fields.length) {
    const known = new Set(fieldNames(config))
    const unknown = fields.filter((f) => !known.has(f))
    if (unknown.length) return { ok: false, error: `契约中没有这些字段：${unknown.join(', ')}` }
  }
  if (scope !== 'auto' && scope !== 'all') {
    return { ok: false, error: `scope 只能是 auto 或 all：${scope}` }
  }

  const flat = await store.latestSubmissions(tableId)
  const byRecord = new Map()
  for (const row of flat) {
    if (!byRecord.has(row.record)) byRecord.set(row.record, [])
    const list = byRecord.get(row.record)
    let sub = list.find((s) => s.channel === row.channel)
    if (!sub) {
      sub = {
        channel: row.channel,
        batch: row.batch,
        record_id: row.record,
        status: row.status,
        submittedAt: row.submittedAt,
        values: {},
        evidence: {},
      }
      list.push(sub)
    }
    sub.values[row.field] = row.value
    sub.evidence[row.field] = row.evidence
  }
  const usedChannels = [...new Set(flat.map((s) => s.channel))].sort()
  const hasDecisionRule = Boolean(gates.pin?.rules?.decision)
  if (usedChannels.length < 2 && !hasDecisionRule) {
    return {
      ok: false,
      error: `目前只有 ${usedChannels.length} 个通道有提交（${usedChannels.join(', ') || '无'}）；至少需要两个独立通道（pin 的 decision 规则可显式放开）`,
    }
  }

  const pinId = gates.record.id
  const chosenFields = fields?.length ? fields : fieldNames(config)
  const lastRun = await store.latestRun('compare', tableId)
  const samePin = lastRun?.summary?.pinId === pinId
  let cells = null
  let skippedCells = 0
  if (scope === 'all' || !samePin) {
    // full pass
  } else {
    const stale = await store.staleCells({ tableId, records: recordIds, fields: chosenFields })
    const covered = new Set(recordIds)
    cells = stale.filter((c) => covered.has(c.record))
    skippedCells = recordIds.length * chosenFields.length - cells.length
    if (cells.length === 0) {
      return {
        ok: true, skipped: true, scope, runId: null, table: tableId,
        records: recordIds.length, fields: chosenFields.length, channels: usedChannels,
        recomputed: 0, skippedCells, accepted: 0, pending: 0, synthesized: 0, byReason: {},
        workspace: store.dbPath,
      }
    }
  }

  let decisionRule = null
  const storedDecision = gates.pin?.rules?.decision
  if (storedDecision) {
    let compiled
    try {
      // Reload FFI bindings from pin's self-contained definitions.
      const ffiDefs = Object.fromEntries(
        (gates.pin?.rules?.ffi ?? [])
          .filter((def) => def.module)
          .map((def) => [def.id, { module: def.module, export: def.export, arity: def.arity }]),
      )
      const ffi = await createFfiRegistryFromDefinitions(ffiDefs, cwd)
      compiled = compileDecisionRule(storedDecision, { ffi })
    } catch (error) {
      return { ok: false, error: `decision 规则无法编译：${error.message}` }
    }
    if (compiled.hash !== storedDecision.hash) {
      return { ok: false, error: 'decision 规则哈希与 pin 封印不一致，请重新签署 curation_pin' }
    }
    decisionRule = { invoke: compiled.invoke, ruleId: storedDecision.id, ruleHash: storedDecision.hash }
  }
  const decisions = await adjudicate({ contract: config, recordIds, fields, submissionsByRecord: byRecord, root: store.cwd, cells, decisionRule })
  const runId = newRunId()
  const stats = summarize(decisions, { pendingLimit: full ? Infinity : 100 })
  const warnings = []
  if (decisions.length > 200 && config.fields.some((f) => {
    const spec = resolveAdjudication(config, f).select
    return isCommand(spec) && !isSelectBatchSpec(spec)
  })) {
    warnings.push(`本次有 ${decisions.length} 格逐格调用 select 外部命令；在 pin 的 adjudication.select 加 "batch": true 可一次判完（见 README 的批量策略）`)
  }
  const pendingItems = decisions
    .filter((d) => d.status !== 'accepted')
    .map((d) => ({
      table: tableId,
      record: d.record,
      field: d.field,
      reason: d.reason,
      votes: (d.votes ?? []).map((v) => ({ channel: v.channel, valid: v.valid, present: v.present, raw: v.raw })),
    }))

  await store.withDb((db) => withTransaction(db, () => {
    insertDecisionsTx(db, {
      tableId, runId, pinId, tablePinId: ctx.tablePin.id, decisions,
    })
    insertRunTx(db, {
      runId,
      kind: 'compare',
      summary: {
        table: tableId, scope: cells ? 'auto' : 'all', recomputed: decisions.length,
        skippedCells, pinId, tablePinRevision: ctx.tablePin.revision, pinnedAt: gates.record.pinnedAt,
        records: recordIds.length, fields: chosenFields.length,
        channels: usedChannels, accepted: stats.accepted, pending: stats.pending,
        pendingTotal: stats.pendingTotal, synthesized: stats.synthesized, byReason: stats.byReason,
      },
      tables: [{ tableId, pinId, summary: { table: tableId, pinId, scope: cells ? 'auto' : 'all', recomputed: decisions.length, accepted: stats.accepted, pending: stats.pending, pendingTotal: stats.pendingTotal } }],
    })
  }))
  await store.writePending(runId, pendingItems)
  return {
    ok: true, runId, table: tableId, scope: cells ? 'auto' : 'all',
    pinId, tablePinRevision: ctx.tablePin.revision, pinnedAt: gates.record.pinnedAt,
    records: recordIds.length, fields: chosenFields.length, channels: usedChannels,
    recomputed: decisions.length, skippedCells, ...stats, warnings, workspace: store.dbPath,
  }
}

export async function doApply(args) {
  const store = storeFor(args.cwd, args.stateDir)
  return locked(store, 'apply', () => doApplyLocked(store, args))
}

async function doApplyLocked(store, { dryRun = false, table, keepBackups = 5, backupRetentionDays = 0 }) {
  // W3.1: keepBackups stays a count cap; backupRetentionDays (0 = off) adds a
  // second gate — only backups that are BOTH past the count cap AND older than
  // the retention window are removed. Defaults keep the old behavior.
  const keepCount = Number.isFinite(keepBackups) ? Math.max(0, Math.floor(keepBackups)) : 5
  const retentionDays = Number.isFinite(backupRetentionDays) && backupRetentionDays > 0 ? backupRetentionDays : 0
  const gates = await requireGates(store)
  if (!gates.ok) return gates
  const ctx = await tableContext(store, gates.pin, table)
  if (ctx.error) return { ok: false, error: ctx.error }
  const config = ctx.config
  const tableId = ctx.table.table
  const delivery = config.delivery
  const fields = config.fields
  const fieldByName = new Map(fields.map((f) => [f.name, f]))

  const latest = await store.latestDecisions(tableId)
  if (!latest.length) return { ok: false, error: '没有比对记录：请先运行 curation_compare' }
  const accepted = latest.filter((d) => d.status === 'accepted')
  if (!accepted.length) return { ok: false, error: '没有任何被两个通道一致确认的格子，未写入' }
  const isProtected = (field) => fieldByName.get(field)?.protected === true
  const applicable = accepted.filter((d) => !isProtected(d.field))
  const protectedSkipped = accepted.length - applicable.length
  const stalePin = accepted.filter((d) => d.pin_id !== gates.record.id)
  if (stalePin.length) {
    return {
      ok: false,
      error: `有 ${stalePin.length} 个接受格来自旧版 pin：落表前必须用当前 pin 重新比对（curation_compare scope="all"）`,
    }
  }

  const decisionRun = await store.latestRun('compare', tableId)
  const decisionRunId = decisionRun?.runId ?? null
  const appliedAt = nowIso()
  const applyRunId = newRunId()
  const valueOf = (d) => (d.value === null || d.value === undefined ? '' : String(d.value))
  // W1.4: the full manifest of this apply run lives outside the DB so an audit
  // can diff it against the ledger (same row count, same cells) or read it
  // without opening SQLite. Dry-run manifests carry a `dry-` prefix and never
  // belong to any apply run.
  const manifestId = dryRun ? `dry-${applyRunId}` : applyRunId
  const manifestAbs = join(store.appliedDir, `${manifestId}.json`)
  let outcome
  try {
    outcome = await store.withDb((db) => {
      const before = loadCurated(db, delivery)
      if (dryRun) {
        const ops = applicable.map((d) => ({ record: String(d.record), field: d.field, value: valueOf(d) }))
        const planned = []
        for (const d of applicable) {
          const previous = before.get(String(d.record))
          if (previous && sameCell(fieldByName.get(d.field), previous[d.field], d.value)) continue
          const stored = previous ? previous[d.field] : null
          planned.push({ decision: d, record: String(d.record), field: d.field, value: valueOf(d), old: stored ?? null, changed: true })
        }
        return {
          result: applyCuration({ db, delivery, fields, ops, dryRun: true }),
          changed: planned.length,
          unchanged: applicable.length - planned.length,
          planned,
          protectedSkipped,
          noop: false,
        }
      }
      const planned = []
      for (const d of applicable) {
        const previous = before.get(String(d.record))
        if (previous && sameCell(fieldByName.get(d.field), previous[d.field], d.value)) continue
        const stored = previous ? previous[d.field] : null
        planned.push({ decision: d, record: String(d.record), field: d.field, value: valueOf(d), old: stored ?? null, changed: true })
      }
      const unchanged = applicable.length - planned.length
      if (!planned.length) {
        withTransaction(db, () => writeAppliedTx(db, {
          runId: applyRunId,
          appliedAt,
          ops: 0,
          backup: null,
          deliveryTable: delivery.table,
          tables: [{ tableId, ops: 0, deliveryTable: delivery.table }],
        }))
        return { result: { ok: true, applied: 0, created: false, addedColumns: [], warnings: [] }, changed: 0, unchanged, planned: [] }
      }
      return { result: null, changed: planned.length, unchanged, planned }
    })
  } catch (e) {
    if (e?.code === WRITE_FAILED) return { ok: false, error: '写入失败', errors: e.errors }
    if (e?.errcode !== undefined || String(e?.code ?? '').startsWith('ERR_SQLITE')) {
      return { ok: false, error: '写入失败', errors: [String(e.message ?? e)] }
    }
    throw e
  }

  let backup = null
  if (!dryRun && outcome.planned.length) {
    const ops = outcome.planned.map((c) => ({ record: c.record, field: c.field, value: c.value }))
    await ensureDir(store.backupsDir)
    const stamp = nowIso().replace(/[:.]/g, '-')
    const backupPath = join(store.backupsDir, `${stamp}__project.sqlite`)
    try {
      outcome = await store.withDb((db) => {
        backup = backupDb(db, backupPath)
        return {
          changed: outcome.changed,
          unchanged: outcome.unchanged,
          planned: outcome.planned,
          result: withTransaction(db, () => {
            const written = applyCurationInTx({ db, delivery, fields, ops })
            insertLedgerTx(db, tableId, outcome.planned.map((c) => ({
              applied_at: appliedAt,
              record: c.record,
              field: c.field,
              old: c.old,
              new: c.value,
              adopted: c.decision.adopted,
              dissent: c.decision.dissent ?? [],
              evidence: c.decision.evidence ?? [],
              run_id: c.decision.run_id,
              decision_id: c.decision.id ?? null,
              apply_run_id: applyRunId,
              changed: true,
            })))
            writeAppliedTx(db, {
              runId: applyRunId,
              appliedAt,
              ops: ops.length,
              backup,
              deliveryTable: delivery.table,
              tables: [{ tableId, ops: ops.length, deliveryTable: delivery.table }],
            })
            return written
          }),
        }
      })
    } catch (e) {
      if (e?.code === WRITE_FAILED) return { ok: false, error: '写入失败', errors: e.errors }
      if (e?.errcode !== undefined || String(e?.code ?? '').startsWith('ERR_SQLITE')) {
        return { ok: false, error: '写入失败', errors: [String(e.message ?? e)] }
      }
      throw e
    }
  }

  if (!outcome.result.ok) return { ok: false, error: '写入失败', errors: outcome.result.errors }
  const warnings = [...(outcome.result.warnings ?? [])]
  if (!dryRun && backup && (keepCount > 0 || retentionDays > 0)) {
    try {
      const pruned = await pruneBackups(store.backupsDir, keepCount, retentionDays)
      if (pruned.removed.length) {
        warnings.push(retentionDays > 0
          ? `已清理 ${pruned.removed.length} 个较旧备份（超出最近 ${keepCount} 个且早于 ${retentionDays} 天）`
          : `已清理 ${pruned.removed.length} 个较旧备份（保留最近 ${keepCount} 个）`)
      }
    } catch (e) {
      warnings.push(`备份清理失败：${e.message}`)
    }
    if (retentionDays > 0) {
      // The apply manifests are derived audit files; they share the backup
      // retention window so `.curation/applied/` cannot grow unbounded.
      try {
        const prunedManifests = await pruneManifests(store.appliedDir, retentionDays)
        if (prunedManifests.removed.length) warnings.push(`已清理 ${prunedManifests.removed.length} 个超过 ${retentionDays} 天的落表清单`)
      } catch (e) {
        warnings.push(`落表清单清理失败：${e.message}`)
      }
    }
  }
  let manifestPath = null
  try {
    await writeJson(manifestAbs, {
      version: 1,
      applyRunId,
      decisionRunId,
      appliedAt,
      dryRun,
      table: tableId,
      delivery: delivery.table,
      counts: {
        applied: outcome.result.applied,
        changed: outcome.changed,
        unchanged: outcome.unchanged,
        protectedSkipped,
      },
      entries: outcome.planned.map((c) => ({
        record: c.record,
        field: c.field,
        old: c.old,
        new: c.value,
        adopted: c.decision.adopted,
        dissent: c.decision.dissent ?? [],
        evidence: c.decision.evidence ?? [],
        runId: c.decision.run_id,
        decisionId: c.decision.id ?? null,
      })),
    })
    manifestPath = toPosix(relative(store.cwd, manifestAbs))
  } catch (e) {
    warnings.push(`完整清单写入失败（账实仍一致，仅文件未落盘）：${e.message}`)
  }
  return {
    ok: true, dryRun, table: tableId,
    applied: outcome.result.applied, changed: outcome.changed, unchanged: outcome.unchanged, protectedSkipped,
    backup, applyRunId, decisionRunId,
    manifestPath,
    delivery: delivery.table, workspace: store.dbPath,
    created: outcome.result.created ?? false,
    addedColumns: outcome.result.addedColumns ?? [],
    warnings,
    sample: outcome.planned.slice(0, 5).map((c) => ({ record: c.record, field: c.field, value: c.value })),
  }
}

/** Parse the timestamp embedded in a pre-apply backup name (ISO with `:`/`.` → `-`). */
function backupTimestamp(name) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z__project\.sqlite$/.exec(name)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7]))
}

/**
 * Keep pre-apply backups under a count cap and, when `retentionDays > 0`, an
 * age cap: a backup is removed only when it is BOTH beyond the newest `keep`
 * entries AND older than `retentionDays`. Names sort chronologically.
 */
export async function pruneBackups(dir, keep, retentionDays = 0) {
  const entries = await fs.readdir(dir)
  const ours = entries.filter((n) => /^\d{4}-/.test(n) && n.endsWith('__project.sqlite')).sort().reverse()
  const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 0
  const over = ours.slice(limit)
  let removed = over
  if (Number.isFinite(retentionDays) && retentionDays > 0) {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
    removed = []
    for (const name of over) {
      let at = backupTimestamp(name)
      if (at === null) {
        try { at = (await fs.stat(join(dir, name))).mtimeMs } catch { at = null }
      }
      if (at !== null && at < cutoff) removed.push(name)
    }
  }
  for (const name of removed) await fs.unlink(join(dir, name))
  return { kept: ours.filter((n) => !removed.includes(n)), removed }
}

/** Delete apply manifests older than `days`; tied to backupRetentionDays. */
export async function pruneManifests(dir, days) {
  let entries
  try { entries = await fs.readdir(dir) } catch { return { removed: [] } }
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  const removed = []
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    try {
      const stat = await fs.stat(join(dir, name))
      if (stat.mtimeMs < cutoff) {
        await fs.unlink(join(dir, name))
        removed.push(name)
      }
    } catch { /* ignore unreadable entries */ }
  }
  return { removed }
}

// ---------------------------------------------------------------------------
// W3.2 curation_restore — restoration is a special apply (compensating ledger
// rows, evidence tables untouched). `mode:'full'` swaps the whole workspace
// file and is reserved for a damaged database.
// ---------------------------------------------------------------------------

export async function doRestore(args) {
  const store = storeFor(args.cwd, args.stateDir)
  // dryRun is a pure read-only preview: taking the project lock would create
  // .curation/ on an empty workspace, so previews run lock-free like doQuery.
  if (args.dryRun === true) return doRestoreLocked(store, args)
  return locked(store, 'restore', () => doRestoreLocked(store, args))
}

async function doRestoreLocked(store, { backup, dryRun = false, mode = 'cells', force = false } = {}) {
  if (mode !== 'cells' && mode !== 'full') return { ok: false, error: `mode 只能是 cells 或 full：${mode}` }
  if (typeof backup !== 'string' || !backup.trim()) return { ok: false, error: 'restore 需要 backup 路径：指向 .curation/backups 下的落表前备份（或任一工作区快照）' }
  let backupAbs
  try {
    backupAbs = resolveInside(store.cwd, backup.trim())
  } catch (e) {
    return { ok: false, error: e.message }
  }
  if (backupAbs === store.dbPath) return { ok: false, error: 'backup 不能指向当前工作区数据库本身' }
  try {
    const stat = await fs.stat(backupAbs)
    if (!stat.isFile()) return { ok: false, error: `备份不是文件：${backup}` }
  } catch {
    return { ok: false, error: `备份不存在：${backup}` }
  }
  let backupDb
  try {
    backupDb = openDb(backupAbs, { readOnly: true })
  } catch (e) {
    return { ok: false, error: `备份无法打开（不是有效的工作区 SQLite）：${e.message}` }
  }
  try {
    const bPin = backupDb.prepare('SELECT id, hash, json FROM pin ORDER BY rowid DESC LIMIT 1').get()
    if (!bPin?.json || !bPin.hash) return { ok: false, error: `不是有效的工作区备份（缺少 pin 记录）：${backup}` }
    const backupPin = parseJsonSafe(bPin.json)
    if (!backupPin || bPin.hash !== pinHash(backupPin)) {
      return { ok: false, error: `备份的 pin 记录校验失败（pin 封印与记录不一致）：${backup}` }
    }
    const backupHash = bPin.hash
    let currentRecord = null
    if (dryRun) {
      // A dry run must not create or migrate the workspace: when the database
      // is absent the current pin is simply unreadable (force still previews).
      if (await store.exists(store.dbPath)) {
        try {
          const ro = openDb(store.dbPath, { readOnly: true })
          try {
            const row = ro.prepare('SELECT id, hash, json FROM pin ORDER BY rowid DESC LIMIT 1').get()
            if (row) currentRecord = { id: row.id, hash: row.hash, pin: parseJsonSafe(row.json) }
          } finally { ro.close() }
        } catch { currentRecord = null }
      }
    } else {
      try { currentRecord = await store.readPinRecord() } catch { currentRecord = null }
    }
    const currentHash = currentRecord?.hash ?? null
    const pinMatches = Boolean(currentHash) && currentHash === backupHash
    if (!pinMatches && !force) {
      return {
        ok: false,
        error: `备份的 pin（${String(backupHash).slice(0, 12)}…）与当前 pin（${currentHash ? `${currentHash.slice(0, 12)}…` : '不可读'}）不一致：` +
          '恢复会带回备份时的口径。确需跨 pin 恢复请显式传 force:true',
      }
    }
    if (mode === 'full') {
      return await restoreFullLocked(store, backupDb, { backup, backupAbs, backupHash, bPinJson: bPin.json, pinMatches, dryRun, currentHash })
    }
    return await restoreCellsLocked(store, backupDb, { backup, backupAbs, dryRun })
  } finally {
    try { backupDb.close() } catch { /* already closed */ }
  }
}

async function restoreCellsLocked(store, backupDb, { backup, backupAbs, dryRun }) {
  // Dry-run previews read everything through a read-only connection: no
  // schema ensure/migration, no WAL switch, no snapshot files on disk.
  let loaded
  if (dryRun) {
    try {
      const ro = openDb(store.dbPath, { readOnly: true })
      try {
        const pinRow = ro.prepare('SELECT id, hash, json FROM pin ORDER BY rowid DESC LIMIT 1').get()
        if (!pinRow?.json) return { ok: false, error: '尚未冻结项目 pin：请先运行 curation_pin' }
        const pin = parseJsonSafe(pinRow.json)
        if (!pin) return { ok: false, error: '工作区中的 pin 记录无法解析：请重新签署 curation_pin' }
        let seal = null
        try { seal = (await fs.readFile(store.sealPath, 'utf8')).trim() } catch (e) { if (e?.code !== 'ENOENT') throw e }
        // Same gate checks as the read-write path (requireGates), so a dryRun
        // cannot pass when the real restore would refuse (e.g. source drift).
        const manifest = await store.readManifest()
        const gate = await collectGateProblems(store, { manifest, pin, recordHash: pinRow.hash, seal, full: false })
        if (gate.problems.length) return { ok: false, error: gate.problems.join('；'), problems: gate.problems }
        const tableInputs = []
        for (const t of activeTables(pin)) {
          const row = ro.prepare('SELECT * FROM table_pin WHERE table_id = ? ORDER BY revision DESC LIMIT 1').get(t.table)
          if (!row) return { ok: false, error: `表 ${t.table} 缺少表级 pin 记录：无法确定交付表` }
          const config = parseJsonSafe(row.json)
          if (!config) return { ok: false, error: `表 ${t.table} 的 pin 记录无法解析：请重新签署 curation_pin` }
          const latest = ro.prepare(`
            SELECT d.* FROM decision d
            JOIN (SELECT MAX(id) AS id FROM decision WHERE table_id = ? GROUP BY record, field) m ON d.id = m.id
            ORDER BY d.record, d.field
          `).all(t.table).map(decodeDecision)
          tableInputs.push({ table: t.table, config, latest })
        }
        loaded = { ok: true, pin, tableInputs }
      } finally { ro.close() }
    } catch (e) {
      return { ok: false, error: `无法以只读方式读取当前工作区（dryRun 不会创建工作区）：${e.message}` }
    }
  } else {
    const gates = await requireGates(store)
    if (!gates.ok) return gates
    const tableInputs = []
    for (const t of activeTables(gates.pin)) {
      const tp = await store.readTablePin(t.table)
      if (!tp) return { ok: false, error: `表 ${t.table} 缺少表级 pin 记录：无法确定交付表` }
      tableInputs.push({ table: t.table, config: tp.config, latest: await store.latestDecisions(t.table) })
    }
    loaded = { ok: true, pin: gates.pin, tableInputs }
  }
  const tables = activeTables(loaded.pin)
  if (!tables.length) return { ok: false, error: '当前 pin 没有 active 表，无法恢复交付表' }
  const targets = []
  const acceptedByTable = new Map()
  for (const t of tables) {
    const input = loaded.tableInputs.find((x) => x.table === t.table)
    if (!input) return { ok: false, error: `表 ${t.table} 缺少表级 pin 记录：无法确定交付表` }
    const config = input.config
    const fields = config.fields
    const fieldByName = new Map(fields.map((f) => [f.name, f]))
    const latest = input.latest
    const accepted = latest.filter((d) => d.status === 'accepted' && !(fieldByName.get(d.field)?.protected === true))
    acceptedByTable.set(t.table, accepted)
    targets.push({ table: t.table, delivery: config.delivery, fields, fieldByName, backupCurated: readCuratedSafe(backupDb, config.delivery) })
  }
  // Protected columns are human-maintained: restore must never write them (the
  // same rule curation_apply follows), not even through a compensating ledger.
  const skippedProtected = [...new Set(targets.flatMap((target) => target.fields
    .filter((f) => f.protected === true && f.name !== target.delivery.key && (target.backupCurated?.header ?? []).includes(f.name))
    .map((f) => f.name)))]
  const appliedAt = nowIso()
  const stamp = appliedAt.replace(/[:.]/g, '-')
  const restoreRunId = `restore-${stamp}`
  const evidencePath = toPosix(relative(store.cwd, backupAbs))
  const evidence = [evidencePath]

  const compute = (db) => {
    const perTable = []
    const work = []
    const samples = []
    let reverts = 0
    let unaffectedRecords = 0
    let stillAccepted = 0
    for (const target of targets) {
      const { table, delivery, fields, fieldByName, backupCurated } = target
      const currentRows = readCuratedSafe(db, delivery)
      const currentMap = new Map()
      if (currentRows) for (const row of currentRows.rows) currentMap.set(String(row[delivery.key]), row)
      const backupMap = new Map()
      if (backupCurated) for (const row of backupCurated.rows) backupMap.set(String(row[delivery.key]), row)
      const backupHeader = new Set(backupCurated ? backupCurated.header : [])
      const restorableFields = fields.filter((f) => f.name !== delivery.key && f.protected !== true && backupHeader.has(f.name))
      const ops = []
      for (const [key, bRow] of backupMap) {
        const cRow = currentMap.get(key)
        for (const f of restorableFields) {
          const expected = bRow[f.name] ?? ''
          const stored = cRow ? (cRow[f.name] ?? '') : ''
          if (sameCell(f, stored, expected)) continue
          ops.push({ record: key, field: f.name, value: expected, old: stored === '' ? null : stored, changed: true })
        }
      }
      let unaffected = 0
      for (const key of currentMap.keys()) if (!backupMap.has(key)) unaffected += 1
      let tableStillAccepted = 0
      for (const d of acceptedByTable.get(table) ?? []) {
        const key = String(d.record)
        const bRow = backupMap.get(key)
        let valueAfter
        if (bRow && backupHeader.has(d.field)) valueAfter = bRow[d.field] ?? ''
        else valueAfter = currentMap.get(key)?.[d.field] ?? ''
        const fieldDef = fieldByName.get(d.field)
        if (!sameCell(fieldDef, valueAfter, d.value ?? '')) tableStillAccepted += 1
      }
      for (const o of ops.slice(0, 5)) samples.push({ table, record: o.record, field: o.field, old: o.old, value: o.value })
      reverts += ops.length
      unaffectedRecords += unaffected
      stillAccepted += tableStillAccepted
      perTable.push({ table, delivery: delivery.table, reverts: ops.length, unaffected, stillAccepted: tableStillAccepted })
      work.push({ table, delivery, fields, ops })
    }
    return {
      perTable,
      work,
      sample: samples.slice(0, 5),
      reverts,
      unaffectedRecords,
      stillAccepted,
    }
  }

  const warnings = []
  if (skippedProtected.length) {
    warnings.push(`已跳过 protected 字段：${skippedProtected.join(', ')}（恢复不会改写这些人工维护列）`)
  }
  const shape = (plan) => ({
    perTable: plan.perTable, sample: plan.sample, reverts: plan.reverts,
    unaffectedRecords: plan.unaffectedRecords, stillAccepted: plan.stillAccepted,
  })

  if (dryRun) {
    let plan
    let ro = null
    try {
      ro = openDb(store.dbPath, { readOnly: true })
      plan = compute(ro)
    } catch (e) {
      return { ok: false, error: `无法以只读方式读取当前工作区（dryRun 不会创建工作区）：${e.message}` }
    } finally {
      try { ro?.close() } catch { /* ignore */ }
    }
    return {
      ok: true, dryRun: true, mode: 'cells', backup, backupAbs,
      restoreRunId: null, appliedAt,
      ...shape(plan),
      preRestoreBackup: null,
      skippedProtected,
      warnings,
    }
  }

  await ensureDir(store.backupsDir)
  const preRestorePath = join(store.backupsDir, `pre-restore-${stamp}.sqlite`)
  try {
    await store.snapshot(preRestorePath)
  } catch (e) {
    return { ok: false, error: `恢复前另存当前工作区失败：${e.message}（未做任何改动）` }
  }

  let outcome
  try {
    outcome = await store.withDb((db) => withTransaction(db, () => {
      const plan = compute(db)
      if (plan.reverts === 0) {
        writeAppliedTx(db, {
          runId: restoreRunId,
          appliedAt,
          ops: 0,
          backup: backupAbs,
          deliveryTable: plan.work.length === 1 ? plan.work[0].delivery.table : null,
          tables: [],
        })
        return plan
      }
      for (const pt of plan.work) {
        if (!pt.ops.length) continue
        applyCurationInTx({
          db,
          delivery: pt.delivery,
          fields: pt.fields,
          ops: pt.ops.map((o) => ({ record: o.record, field: o.field, value: o.value })),
        })
        insertLedgerTx(db, pt.table, pt.ops.map((o) => ({
          applied_at: appliedAt,
          record: o.record,
          field: o.field,
          old: o.old,
          new: o.value,
          adopted: [],
          dissent: [],
          evidence,
          run_id: null,
          decision_id: null,
          apply_run_id: restoreRunId,
          changed: true,
        })))
      }
      writeAppliedTx(db, {
        runId: restoreRunId,
        appliedAt,
        ops: plan.reverts,
        backup: backupAbs,
        deliveryTable: plan.work.length === 1 ? plan.work[0].delivery.table : null,
        tables: plan.work.filter((pt) => pt.ops.length).map((pt) => ({ tableId: pt.table, ops: pt.ops.length, deliveryTable: pt.delivery.table })),
      })
      return plan
    }))
  } catch (e) {
    if (e?.code === WRITE_FAILED) return { ok: false, error: '写入失败', errors: e.errors }
    if (e?.errcode !== undefined || String(e?.code ?? '').startsWith('ERR_SQLITE')) {
      return { ok: false, error: '写入失败', errors: [String(e.message ?? e)] }
    }
    throw e
  }

  return {
    ok: true, dryRun: false, mode: 'cells', backup, backupAbs,
    restoreRunId, appliedAt,
    ...shape(outcome),
    preRestoreBackup: preRestorePath,
    skippedProtected,
    warnings,
  }
}

async function restoreFullLocked(store, backupDb, { backup, backupAbs, backupHash, bPinJson, pinMatches, dryRun, currentHash }) {
  const countLedger = (db) => {
    try { return Number(db.prepare('SELECT COUNT(*) AS c FROM ledger').get()?.c ?? 0) } catch { return null }
  }
  const backupLedgerRows = countLedger(backupDb)
  let currentLedgerRows = null
  if (await store.exists(store.dbPath)) {
    try {
      const ro = openDb(store.dbPath, { readOnly: true })
      try { currentLedgerRows = countLedger(ro) } finally { ro.close() }
    } catch { currentLedgerRows = null }
  }
  const base = {
    ok: true, dryRun, mode: 'full', backup, backupAbs,
    backupPinHash: backupHash, currentPinHash: currentHash, pinMatches,
    ledgerRows: backupLedgerRows, currentLedgerRows,
  }
  if (dryRun) return base
  await ensureDir(store.backupsDir)
  const stamp = nowIso().replace(/[:.]/g, '-')
  const preRestorePath = join(store.backupsDir, `pre-restore-${stamp}.sqlite`)
  try {
    await store.snapshot(preRestorePath)
  } catch (e) {
    return { ok: false, error: `恢复前另存当前工作区失败：${e.message}（未做任何改动）` }
  }
  const tmp = join(store.dir, `restore-${stamp}.tmp`)
  const oldDir = join(store.dir, `restore-${stamp}.old`)
  const moved = []
  // Restore the staged old files in reverse order. If any rename back fails,
  // keep oldDir (and report it) instead of deleting the only copy of the old DB.
  const rollback = async () => {
    const failed = []
    for (const entry of [...moved].reverse()) {
      try {
        await fs.rename(entry.to, entry.from)
      } catch (e) {
        failed.push({ from: entry.from, to: entry.to, error: e.message })
      }
    }
    if (failed.length) return failed
    try { await fs.rm(oldDir, { recursive: true, force: true }) } catch { /* empty staging dir left behind at worst */ }
    return failed
  }
  const stagedSidecars = [`${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`]
  try {
    const bytes = await fs.readFile(backupAbs)
    await fs.writeFile(tmp, bytes)
    // A plain copy of a live WAL-mode database misses everything still sitting
    // in its -wal sidecar. Stage that sidecar next to the copy and checkpoint
    // it into the staged main file before the swap.
    let walBytes = null
    try { walBytes = await fs.readFile(`${backupAbs}-wal`) } catch (e) { if (e?.code !== 'ENOENT') throw e }
    if (walBytes && walBytes.length > 0) {
      await fs.writeFile(`${tmp}-wal`, walBytes)
      const staged = openDb(tmp)
      try { staged.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() } finally { staged.close() }
      for (const p of stagedSidecars) { try { await fs.unlink(p) } catch { /* already gone */ } }
    }
  } catch (e) {
    for (const p of [tmp, ...stagedSidecars]) { try { await fs.unlink(p) } catch { /* absent */ } }
    return { ok: false, error: `整库恢复失败（当前工作区未改）：${e.message}`, preRestoreBackup: preRestorePath }
  }
  // Stage the old database and its sidecars together before swapping: a failed
  // rename can then be rolled back so the workspace really is unchanged.
  try {
    await fs.mkdir(oldDir, { recursive: true })
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const from = `${store.dbPath}${suffix}`
      const to = join(oldDir, `project.sqlite${suffix}`)
      try {
        await fs.rename(from, to)
        moved.push({ from, to })
      } catch (e) {
        if (e?.code !== 'ENOENT') throw new Error(`整理旧工作区文件失败（${suffix || '主库'}）：${e.message}`)
      }
    }
    await fs.rename(tmp, store.dbPath)
  } catch (e) {
    try { await fs.unlink(tmp) } catch { /* absent */ }
    const failed = await rollback()
    if (failed.length) {
      const oldRel = toPosix(relative(store.cwd, oldDir))
      const leftovers = failed.map((f) => `${toPosix(relative(store.cwd, f.to))}（${f.error}）`).join('；')
      return {
        ok: false,
        rollbackFailed: true,
        rollbackDir: oldRel,
        error: `整库恢复失败，且回滚未完成（旧库未放回原位；残留在 ${oldRel}：${leftovers}；请手工移回后再重试）：${e.message}`,
        preRestoreBackup: preRestorePath,
      }
    }
    return { ok: false, error: `整库恢复失败（当前工作区未改）：${e.message}`, preRestoreBackup: preRestorePath }
  }
  const warnings = []
  try { await fs.rm(oldDir, { recursive: true, force: true }) } catch (e) { warnings.push(`恢复后清理旧库暂存目录失败：${e.message}`) }
  try {
    await fs.writeFile(store.sealPath, `${backupHash}\n`, 'utf8')
    await writeJson(store.pinMirrorPath, JSON.parse(bPinJson))
  } catch (e) {
    warnings.push(`pin 封印/镜像同步失败：${e.message}`)
  }
  let restoredLedgerRows = backupLedgerRows
  let restoredHash = null
  try {
    restoredLedgerRows = await store.withDb((db) => countLedger(db))
    restoredHash = (await store.readPinRecord())?.hash ?? null
  } catch (e) {
    warnings.push(`恢复后的工作区无法读取：${e.message}`)
  }
  if (restoredHash && restoredHash !== backupHash) warnings.push(`恢复后的 pin hash 与备份不一致：${restoredHash}`)
  return { ...base, dryRun: false, preRestoreBackup: preRestorePath, ledgerRows: restoredLedgerRows, warnings }
}

/** Export curated tables through a registered or project-defined exporter. */
export async function doExport({ cwd, stateDir, format = 'csv', out = null, table = null, includeRetired = false }) {
  const store = storeFor(cwd, stateDir)
  const gates = await requireGates(store)
  if (!gates.ok) return gates
  const pin = gates.pin
  let entries
  if (table) {
    const found = (pin.tables ?? []).find((t) => t.table === table)
    if (!found) return { ok: false, error: `pin 中没有这张表：${table}（可用：${(pin.tables ?? []).map((t) => t.table).join(', ')}）` }
    entries = [found]
  } else {
    entries = (pin.tables ?? []).filter((t) => (t.status ?? 'active') === 'active' || includeRetired)
  }
  if (!entries.length) return { ok: false, error: '没有可导出的表（全部退役或未登记）' }

  const external = Object.fromEntries((await store.listExporters())
    .map((e) => [e.name, { command: e.command, args: e.args }]))
  let exporter
  try {
    exporter = resolveExporter(format, external)
  } catch (e) {
    return { ok: false, error: e.message }
  }
  const stamp = nowIso().replace(/[:.]/g, '-')
  const preloaded = []
  for (const entry of entries) {
    const tablePin = await store.readTablePin(entry.table)
    if (!tablePin) return { ok: false, error: `表 ${entry.table} 还没有 pin 记录` }
    const delivery = tablePin.config.delivery
    if (format === 'sqlite' && entries.length > 1) {
      preloaded.push({ entry, tablePin, delivery, curated: await store.withDb((db) => readCuratedSafe(db, delivery)) })
      continue
    }
    const curated = await store.withDb((db) => readCuratedSafe(db, delivery))
    if (!curated) return { ok: false, error: `交付表尚未生成：${delivery.table}（先运行 curation_apply）` }
    preloaded.push({ entry, tablePin, delivery, curated })
  }
  if (format === 'sqlite' && entries.length > 1) {
    const missing = preloaded.filter((p) => !p.curated).map((p) => p.delivery.table)
    if (missing.length) return { ok: false, error: `交付表尚未生成：${missing.join(', ')}（先运行 curation_apply）` }
    const dir = join(store.dir, 'exports')
    await ensureDir(dir)
    const target = out ? resolveInside(cwd, out) : join(dir, `curated-${stamp}.sqlite`)
    await writeCuratedSnapshot(target, preloaded)
    return {
      ok: true, format, kind: 'sqlite', tables: preloaded.map((p) => p.delivery.table),
      path: toPosix(target), workspace: store.dbPath,
      results: preloaded.map((p) => ({ table: p.delivery.table, path: toPosix(target), rows: p.curated.rows.length, columns: p.curated.header.length })),
    }
  }
  if (entries.length > 1) {
    return { ok: false, error: `工作区有 ${entries.length} 张表：单表格式请用 table 指定一张（或 format="sqlite" 一次导出全部）` }
  }

  const only = preloaded[0]
  let target
  if (out) target = resolveInside(cwd, out)
  else {
    const dir = join(store.dir, 'exports')
    await ensureDir(dir)
    target = join(dir, `${only.delivery.table}-${stamp}.${exporter.extension}`)
  }
  const config = only.tablePin.config
  const result = await runExporter(format, {
    contract: config, external, cwd, table: only.delivery.table, key: only.delivery.key,
    columns: only.curated.header, rows: only.curated.rows, fields: config.fields, out: target,
  })
  const entryResult = {
    ok: true, format, kind: result.kind ?? exporter.kind, table: only.delivery.table,
    path: toPosix(target), rows: result.rows ?? only.curated.rows.length,
    columns: result.columns ?? only.curated.header.length, workspace: store.dbPath,
  }
  return { ...entryResult, results: [{ table: only.delivery.table, path: entryResult.path, rows: entryResult.rows, columns: entryResult.columns }] }
}

/** Write one snapshot database with every curated table (multi-table sqlite export). */
async function writeCuratedSnapshot(target, tables) {
  await ensureDir(dirname(target))
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await fs.rm(tmp, { force: true })
  const db = openDb(tmp)
  try {
    withTransaction(db, () => {
      for (const { delivery, curated, tablePin } of tables) {
        const header = curated.header
        const fieldByName = new Map((tablePin.config.fields ?? []).map((f) => [f.name, f]))
        const cols = header.map((c) => (c === delivery.key
          ? `${quoteIdent(c)} TEXT PRIMARY KEY`
          : `${quoteIdent(c)} ${fieldByName.get(c)?.type === 'number' ? 'REAL' : 'TEXT'}`))
        db.exec(`CREATE TABLE ${quoteIdent(delivery.table)} (${cols.join(', ')})`)
        const stmt = db.prepare(`INSERT INTO ${quoteIdent(delivery.table)} (${header.map(quoteIdent).join(', ')}) VALUES (${header.map(() => '?').join(', ')})`)
        for (const row of curated.rows) stmt.run(...header.map((c) => (row[c] === '' || row[c] === undefined ? null : row[c])))
      }
    })
  } finally {
    db.close()
  }
  await fs.rename(tmp, target)
}

/** List, add or remove project-level exporters (stored in the workspace). */
export async function doExporter(args) {
  if (args?.action === 'add' && args?.command) {
    return { ok: false, error: 'External command exporters are disabled in offline SSP mode' }
  }
  const store = storeFor(args.cwd, args.stateDir)
  const op = args.action === 'list' ? null : 'exporter'
  if (!op) return doExporterLocked(store, args)
  return locked(store, op, () => doExporterLocked(store, args))
}

async function doExporterLocked(store, { action = 'list', name, command, args = [] }) {
  if (action === 'list') {
    return { ok: true, builtins: listExporters(), project: await store.listExporters(), workspace: store.dbPath }
  }
  if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'name 必填' }
  if (backendNames().includes(name)) {
    return { ok: false, error: `${name} 是内置导出格式，项目导出器不能覆盖内置名称` }
  }
  if (action === 'add') {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name)) {
      return { ok: false, error: 'name 只能用字母开头，字母数字_-，最长 32' }
    }
    if (typeof command !== 'string' || !command.trim()) {
      return { ok: false, error: 'command 必填：在项目根目录经 shell 执行的命令（写出 $CURATION_EXPORT_OUT）' }
    }
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
      return { ok: false, error: 'args 必须是字符串数组' }
    }
    await store.upsertExporter({ name, command, args })
    return { ok: true, action: 'add', name, command, args, workspace: store.dbPath }
  }
  if (action === 'remove') {
    const removed = await store.removeExporter(name)
    return { ok: true, action: 'remove', name, removed, workspace: store.dbPath }
  }
  return { ok: false, error: 'action 只支持 list、add、remove' }
}

/** Package the project (workspace snapshot + pin + referenced scripts). */
export async function doPack(args) {
  const store = storeFor(args.cwd, args.stateDir)
  return locked(store, 'pack', () => doPackLocked(store, args), { ttlMs: 20 * 60 * 1000 })
}

async function doPackLocked(store, { cwd, out = null, label = null }) {
  const target = out ? resolveInside(cwd, out) : null
  return buildPack(store, { out: target, label })
}

function runVerifyCmd(cwd, cmd, tableId) {
  if (!cmd) return null
  const r = spawnSync(cmd, {
    cwd, shell: true, encoding: 'utf8', timeout: 15 * 60 * 1000, maxBuffer: 8 << 20,
    env: { ...process.env, CURATION_TABLE: tableId ?? '' },
  })
  return { cmd, exitCode: r.status ?? -1, signal: r.signal ?? null, stdout: tail(r.stdout), stderr: tail(r.stderr) }
}

/**
 * Read-only query over the workspace. No lock, no gates, no writes: it only
 * needs the workspace file to exist. Used to replace ad-hoc `sqlite3` access.
 */
export async function doQuery({ cwd = process.cwd(), stateDir, what, as: asMode, ...filters } = {}) {
  const store = storeFor(cwd, stateDir)
  if (asMode !== undefined && asMode !== null && asMode !== 'submit') {
    return { ok: false, error: `未知的 as：${asMode}（目前只支持 as: "submit"）` }
  }
  let db = null
  try {
    await fs.access(store.dbPath)
  } catch {
    return { ok: false, error: '工作区尚未建立：先运行 curation_init' }
  }
  try {
    db = openDb(store.dbPath, { readOnly: true })
    if (asMode === 'submit') {
      if (what && what !== 'submissions') return { ok: false, error: 'as:"submit" 只能与 what:"submissions" 一起使用' }
      const channel = filters.channel ? String(filters.channel) : ''
      if (!channel) return { ok: false, error: 'as:"submit" 必须指定 channel（一次导出只含一个通道，才能原样重投）' }
      // All latest rows: a truncated export would silently drop fields from
      // the round trip, so `limit` does not apply here.
      const rows = runQuery(db, { what: 'submissions', ...filters, values: true, all: true, limit: undefined })
      if (!rows.length) {
        return { ok: false, error: `通道 ${channel} 没有可导出的已提交记录${filters.record ? `（记录 ${filters.record}）` : ''}` }
      }
      const exportTables = [...new Set(rows.map((r) => r.table))]
      if (exportTables.length > 1) {
        return {
          ok: false,
          error: `通道 ${channel} 的最新提交跨 ${exportTables.length} 张表（${exportTables.join(', ')}）：as:"submit" 一次只导出一张表（文件没有表维度，混在一起无法原样重投），请传 table 指定要导出的表`,
        }
      }
      const exportTable = exportTables[0]
      // One JSON line per latest (table, channel, record) submission, in the
      // nested shape loadSubmissionRows accepts: {table, record_id, status, values, evidence}.
      // The top-level table makes the export self-describing and is checked on
      // re-submission (doSubmitLocked rejects rows whose table differs from the
      // target table; it never routes them).
      const groups = new Map()
      for (const r of rows) {
        const k = `${r.table}\u0000${r.channel}\u0000${r.record}`
        let g = groups.get(k)
        if (!g) {
          g = { table: exportTable, record_id: r.record, status: r.status, values: {}, evidence: {} }
          groups.set(k, g)
        }
        // A latest submission with no values arrives as a single placeholder
        // row (LEFT JOIN, field NULL): keep the record, with an empty values map.
        if (r.field === null || r.field === undefined) continue
        g.values[r.field] = r.value ?? ''
        if (r.evidence !== null && r.evidence !== undefined) g.evidence[r.field] = r.evidence
      }
      const lines = []
      for (const g of groups.values()) {
        if (!Object.keys(g.evidence).length) delete g.evidence
        lines.push(JSON.stringify(g))
      }
      const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_')
      const fileName = `submissions-${safe(exportTable)}-${safe(channel)}.jsonl`
      const abs = join(store.dir, 'exports', fileName)
      await atomicWrite(abs, lines.join('\n') + '\n')
      return {
        ok: true, what: 'submissions', as: 'submit', workspace: store.dbPath,
        data: {
          path: toPosix(relative(store.cwd, abs)),
          channel,
          table: exportTable,
          records: groups.size,
          values: rows.filter((r) => r.field !== null && r.field !== undefined).length,
        },
      }
    }
    let extra = {}
    if (what === 'stale') {
      // Record sets of file/db kinds can only be expanded against the workspace,
      // so resolve them here (read-only) and hand the lists to the query layer.
      const pinRow = db.prepare('SELECT json FROM pin ORDER BY rowid DESC LIMIT 1').get()
      const pin = pinRow ? parseJsonSafe(pinRow.json) : null
      if (pin?.tables) {
        const statusOf = new Map((pin.registry ?? []).map((r) => [r.tableId, r.status]))
        const wanted = pin.tables
          .filter((t) => (t.status ?? statusOf.get(t.table) ?? 'active') === 'active')
          .filter((t) => !filters.table || t.table === String(filters.table))
        const recordsByTable = {}
        for (const t of wanted) {
          const tp = db.prepare('SELECT json FROM table_pin WHERE table_id = ? ORDER BY revision DESC LIMIT 1').get(t.table)
          if (!tp) continue
          const config = parseJsonSafe(tp.json)
          if (!config) continue
          try {
            recordsByTable[t.table] = await resolveRecordIds(cwd, config)
          } catch (e) {
            return { ok: false, error: `无法解析表 ${t.table} 的记录集：${e.message}` }
          }
        }
        extra = { recordsByTable }
      }
    }
    const data = runQuery(db, { what, ...filters, ...extra })
    return { ok: true, what, workspace: store.dbPath, data }
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/** Append a free-form note to the project or one table (append-only event). */
export async function doNote({ cwd = process.cwd(), stateDir, text, table = null } = {}) {
  const body = String(text ?? '').trim()
  if (!body) return { ok: false, error: 'note 内容不能为空' }
  const store = storeFor(cwd, stateDir)
  try {
    await fs.access(store.manifestPath)
  } catch {
    return { ok: false, error: '项目尚未初始化：先运行 curation_init' }
  }
  if (table) {
    const known = await store.listTables()
    if (!known.some((row) => row.tableId === table)) {
      return { ok: false, error: `表未登记：${table}（先运行 curation_init 预告，或 curation_pin 登记）` }
    }
  }
  const pinRecord = await store.readPinRecord()
  const info = await store.addNote({ tableId: table ?? null, text: body, pinId: pinRecord?.id ?? null })
  return { ok: true, scope: table ? 'table' : 'project', table: table ?? null, at: info.at, pinId: info.pinId ?? null }
}

export async function doVerify(args) {
  const store = storeFor(args.cwd, args.stateDir)
  return locked(store, 'verify', () => doVerifyLocked(store, args), { ttlMs: 25 * 60 * 1000 })
}

function fieldByNameProtected(config, field) {
  return (config.fields ?? []).find((f) => f.name === field)?.protected === true
}

async function verifyTable(store, cwd, tableId, gates) {
  const checks = []
  const add = (name, ok, detail, severity = 'fail') => checks.push({ name, status: ok ? 'pass' : severity, detail })
  const tablePin = await store.readTablePin(tableId)
  if (!tablePin) {
    add('table_pin_present', false, `表 ${tableId} 还没有 pin 记录：请重新签署 curation_pin`)
    return { table: tableId, status: 'FAIL', checks, accepted: 0, pending: 0, total: 0, pendingByReason: {}, verifyCmd: null, revision: null }
  }
  const config = tablePin.config
  const delivery = config.delivery
  const fields = fieldNames(config)
  const recordIds = []
  try {
    const ids = await resolveRecordIds(cwd, config)
    recordIds.push(...ids)
    add('records_resolvable', ids.length > 0, `表 ${tableId}：记录 ${ids.length} 条`)
  } catch (e) {
    add('records_resolvable', false, e.message)
  }

  const latest = await store.latestDecisions(tableId)
  const submissions = await store.latestSubmissions(tableId)
  const cellKey = (record, field) => `${record}\u0000${field}`
  const byCell = new Map(latest.map((d) => [cellKey(d.record, d.field), d]))
  const submittedCells = new Set(submissions.map((s) => cellKey(s.record, s.field)))
  const accepted = latest.filter((d) => d.status === 'accepted')
  const pending = latest.filter((d) => d.status !== 'accepted')
  const total = recordIds.length * fields.length
  const currentPin = gates.record.id
  const stalePin = latest.filter((d) => d.pin_id !== currentPin)

  const missingCells = []
  for (const record of recordIds) for (const field of fields) if (!byCell.has(cellKey(record, field))) missingCells.push(`${record}.${field}`)
  const notAttempted = missingCells.filter((cell) => !submittedCells.has(cell))
  const undecided = missingCells.filter((cell) => submittedCells.has(cell))
  const coverage = {
    total,
    decided: total - missingCells.length,
    missing: missingCells.length,
    notAttempted: notAttempted.length,
    undecided: undecided.length,
  }
  add('coverage', missingCells.length === 0 && stalePin.length === 0, stalePin.length
    ? `${stalePin.length} 格来自旧 pin，需要重新比对`
    : missingCells.length
      ? `未裁定 ${missingCells.length}/${total} 格（未尝试 ${notAttempted.length}，已提交未裁定 ${undecided.length}），例如 ${missingCells.slice(0, 5).join(', ')}`
      : `${total}/${total} 格都有当前 pin 的比对记录`)

  const weak = accepted.filter((d) => (d.rule_id
    ? d.proof === null || d.proof === undefined
    : !Array.isArray(d.adopted) || d.adopted.length < 2))
  add('accepted_by_rule', weak.length === 0,
    weak.length
      ? `${weak.length} 格接受结果缺少判定规则证明或不足两个一致通道`
      : '所有接受结果都有当前判定规则证明；旧原生结果保持双通道约束')

  const noEvidence = accepted.filter((d) => {
    if (d.normalized === '') return false
    return !(d.evidence ?? []).some((e) => e.page !== null || e.quote)
  })
  if (config.evidence?.required === false) {
    add('evidence_present', true, '契约不要求证据（evidence.required = false）')
  } else {
    add('evidence_present', noEvidence.length === 0, noEvidence.length ? `${noEvidence.length} 格缺少页码或原文证据` : '接受格均有证据')
  }

  let curated = null
  try {
    curated = await store.withDb((db) => readCuratedSafe(db, delivery))
  } catch (e) {
    add('delivery_matches', false, e.message)
  }
  if (curated) {
    const byKey = new Map(curated.rows.map((r) => [String(r[delivery.key]), r]))
    const fieldByName = new Map(config.fields.map((f) => [f.name, f]))
    const missingRecords = recordIds.filter((id) => !byKey.has(id))
    const mismatches = accepted.filter((d) => {
      if (fieldByName.get(d.field)?.protected) return false
      const row = byKey.get(String(d.record))
      return !row || !sameCell(fieldByName.get(d.field), row[d.field] ?? '', d.value ?? '')
    })
    add('delivery_matches', missingRecords.length === 0 && mismatches.length === 0,
      missingRecords.length === 0 && mismatches.length === 0
        ? `${delivery.table} 与 ${accepted.length} 个接受格一致`
        : `记录缺失 ${missingRecords.length}，值不一致 ${mismatches.length}`)
  } else if (checks.every((c) => c.name !== 'delivery_matches')) {
    add('delivery_matches', false, `交付表尚未生成：${delivery.table}（先运行 curation_apply）`)
  }

  const runIds = [...new Set(latest.map((d) => d.run_id).filter(Boolean))]
  const missingRuns = []
  for (const rid of runIds) if (!(await store.getRun(rid))) missingRuns.push(rid)
  add('decision_runs_recorded', missingRuns.length === 0,
    missingRuns.length ? `比对引用了不存在的运行记录：${missingRuns.slice(0, 5).join(', ')}` : `${runIds.length} 次比对均有运行快照`)

  const ledger = await store.latestLedger(tableId)
  const ledgerKeys = new Set(ledger.map((r) => `${r.record}\u0000${r.field}\u0000${r.new_value ?? ''}`))
  const noLedger = accepted.filter((d) => !fieldByNameProtected(config, d.field)
    && !ledgerKeys.has(`${d.record}\u0000${d.field}\u0000${String(d.value ?? '')}`))
  const changedRows = ledger.filter((r) => Number(r.changed ?? 1) === 1).length
  add('ledger_complete', noLedger.length === 0,
    noLedger.length
      ? `${noLedger.length} 个接受格没有落表留痕`
      : `留痕 ${ledger.length} 行（${changedRows} 行实际改动）`)

  const ratio = total ? accepted.length / total : 0
  const minRatio = config.gates?.minAcceptedRatio ?? 0
  add('accept_ratio', ratio >= minRatio, `接受比例 ${(ratio * 100).toFixed(2)}% / 门槛 ${(minRatio * 100).toFixed(0)}%`)

  if (pending.length) {
    add('pending_cells', false, `${pending.length} 格待裁定（未自动改表，不计为已核实）`, 'conditional')
  } else {
    add('pending_cells', true, '无待裁定格')
  }

  const verifyCmd = runVerifyCmd(cwd, config.gates?.verifyCmd, tableId)
  if (verifyCmd) add('verify_cmd', verifyCmd.exitCode === 0, `${verifyCmd.cmd} → exit ${verifyCmd.exitCode}`)

  const failed = checks.filter((c) => c.status === 'fail')
  const conditional = checks.filter((c) => c.status === 'conditional')
  const status = failed.length ? 'FAIL' : conditional.length ? 'CONDITIONAL' : 'PASS'
  const pendingByReason = {}
  for (const d of pending) {
    const key = d.reason ?? 'unknown'
    pendingByReason[key] = (pendingByReason[key] ?? 0) + 1
  }
  return {
    ok: status === 'PASS', status, table: tableId, checks,
    accepted: accepted.length, pending: pending.length, pendingByReason, total, coverage,
    verifyCmd, problems: gates.problems,
  }
}


const worstStatus = (statuses) => (statuses.includes('FAIL') ? 'FAIL' : statuses.includes('CONDITIONAL') ? 'CONDITIONAL' : 'PASS')

/**
 * Verify one table (`table`) or every active table (no `table`). Project-level
 * checks run once; table checks run per table; the project result is the
 * conjunction of all of them (FAIL > CONDITIONAL > PASS).
 */
/**
 * Append checks from an optional `pin.rules.verify` procedure. The native
 * checks are never removed: a custom rule can only add gates, so an existing
 * FAIL stays a FAIL. A rule may return `{ok:false}` or a checks array.
 */
async function applyVerifyRule(result, gates) {
  const stored = gates.pin?.rules?.verify
  if (!stored) return result
  const checks = [...result.checks]
  const add = (name, ok, detail, severity = 'fail') => checks.push({ name, status: ok ? 'pass' : severity, detail })
  let compiled
  try {
    // Reload FFI bindings from pin's self-contained definitions.
    const ffiDefs = Object.fromEntries(
      (gates.pin?.rules?.ffi ?? [])
        .filter((def) => def.module)
        .map((def) => [def.id, { module: def.module, export: def.export, arity: def.arity }]),
    )
    const ffi = await createFfiRegistryFromDefinitions(ffiDefs, gates.cwd ?? process.cwd())
    compiled = compileDecisionRule(stored, { ffi })
  } catch (e) {
    add('verify_rule', false, `verify 规则编译失败：${e.message}`)
    return { ...result, checks, status: 'FAIL' }
  }
  if (compiled.hash !== stored.hash) {
    add('verify_rule_provenance', false, `verify 规则哈希不一致：pin 记录 ${stored.hash}，当前 ${compiled.hash}`)
    return { ...result, checks, status: 'FAIL' }
  }
  let out
  try {
    out = await compiled.invoke([{
      table: result.table,
      status: result.status,
      checks: result.checks,
      accepted: result.accepted,
      pending: result.pending,
      total: result.total,
      pendingByReason: result.pendingByReason,
    }])
  } catch (e) {
    add('verify_rule', false, `verify 规则执行失败：${e.message}`)
    return { ...result, checks, status: 'FAIL' }
  }
  if (!out || typeof out !== 'object' || Array.isArray(out)) {
    add('verify_rule', false, 'verify 规则必须返回对象')
    return { ...result, checks, status: 'FAIL' }
  }
  if (Array.isArray(out.checks)) {
    out.checks.forEach((c, i) => {
      const name = typeof c?.name === 'string' && c.name.trim() ? c.name.trim() : `check-${i + 1}`
      const raw = String(c?.status ?? '').toLowerCase()
      const status = raw === 'pass' || raw === 'conditional' || raw === 'fail' ? raw : 'fail'
      add(`rule.${name}`, status === 'pass', String(c?.detail ?? ''), status)
    })
  }
  if (out.ok === false) add('verify_rule_ok', false, String(out.reason ?? 'verify 规则拒绝通过'))
  const status = worstStatus(checks.map((c) => (c.status === 'pass' ? 'PASS' : c.status === 'conditional' ? 'CONDITIONAL' : 'FAIL')))
  return { ...result, checks, status }
}

async function doVerifyLocked(store, { cwd, table = null, includeRetired = false }) {
  const gates = await loadGates(store, { full: true })
  const projectChecks = []
  const add = (name, ok, detail, severity = 'fail') => projectChecks.push({ name, status: ok ? 'pass' : severity, detail })

  add('state_present', Boolean(gates.manifest && gates.pin), gates.manifest && gates.pin ? '基线与 pin 存在' : '缺少基线或 pin')
  const seal = await store.readPinSeal()
  add('pin_intact', Boolean(gates.pin) && Boolean(seal) && seal === pinHash(gates.pin), 'pin 封印与工作区存储一致')
  add('manifest_intact', Boolean(gates.manifestCheck?.ok), gates.manifestCheck
    ? `检查 ${gates.manifestCheck.checked} 个源文件：变化 ${gates.manifestCheck.changed.length}，缺失 ${gates.manifestCheck.missing.length}，新增 ${gates.manifestCheck.added.length}`
    : '无基线')

  const migrationPending = (await store.getMeta('migration_pending')) === '1'
  add('migration_pending', !migrationPending,
    migrationPending ? '迁移占位 pin 尚未重签：请 curation_pin 重签完善 project/records，然后重新 compare/apply' : '无迁移中间态',
    'conditional')

  let schemaOk = false
  let schemaDetail = ''
  try {
    const dbVersion = await store.withDb((db) => Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0))
    const head = await fs.readFile(store.schemaPath, 'utf8')
    schemaOk = head.includes(`user_version=${dbVersion}`)
    schemaDetail = schemaOk
      ? `schema.sql 与 user_version=${dbVersion} 一致`
      : `schema.sql 头与当前 user_version=${dbVersion} 不一致（派生物，下次打开工作区会重建）`
  } catch (e) {
    schemaDetail = `schema.sql 尚未生成：${e.message}`
  }
  add('schema_snapshot', schemaOk, schemaDetail, 'conditional')

  const project = { checks: projectChecks }
  if (!gates.pin) {
    return { ok: false, status: 'FAIL', checks: projectChecks, project, tables: [], problems: gates.problems }
  }

  let chosen
  if (table) {
    const found = (gates.pin.tables ?? []).find((t) => t.table === table)
    if (!found) {
      const err = `pin 中没有这张表：${table}（可用：${(gates.pin.tables ?? []).map((t) => t.table).join(', ')}）`
      projectChecks.push({ name: 'table_context', status: 'fail', detail: err })
      return { ok: false, status: 'FAIL', checks: projectChecks, project, tables: [], problems: [...gates.problems, err] }
    }
    if ((found.status ?? 'active') === 'retired' && !includeRetired) {
      const err = `表 ${table} 已退役：只读。查看历史结果请传 includeRetired:true`
      projectChecks.push({ name: 'table_context', status: 'fail', detail: err })
      return { ok: false, status: 'FAIL', checks: projectChecks, project, tables: [], problems: [...gates.problems, err] }
    }
    chosen = [table]
  } else {
    chosen = (gates.pin.tables ?? []).filter((t) => (t.status ?? 'active') === 'active').map((t) => t.table)
  }
  if (!chosen.length) {
    projectChecks.push({ name: 'tables_present', status: 'fail', detail: '没有可验收的表（全部退役或未登记）' })
    return { ok: false, status: 'FAIL', checks: projectChecks, project, tables: [], problems: gates.problems }
  }

  const tables = []
  for (const tid of chosen) tables.push(await applyVerifyRule(await verifyTable(store, cwd, tid, gates), gates))
  const status = worstStatus([...projectChecks.map((c) => (c.status === 'pass' ? 'PASS' : c.status === 'conditional' ? 'CONDITIONAL' : 'FAIL')), ...tables.map((t) => t.status)])
  const single = tables.length === 1 ? tables[0] : null
  const coverage = single
    ? single.coverage
    : {
        total: tables.reduce((n, t) => n + (t.coverage?.total ?? 0), 0),
        decided: tables.reduce((n, t) => n + (t.coverage?.decided ?? 0), 0),
        missing: tables.reduce((n, t) => n + (t.coverage?.missing ?? 0), 0),
        notAttempted: tables.reduce((n, t) => n + (t.coverage?.notAttempted ?? 0), 0),
        undecided: tables.reduce((n, t) => n + (t.coverage?.undecided ?? 0), 0),
      }
  const checks = single
    ? [...projectChecks, ...single.checks]
    : [...projectChecks, ...tables.flatMap((t) => t.checks.map((c) => ({ ...c, name: `${t.table}.${c.name}` })))]
  return {
    ok: status === 'PASS', status, checks, project, tables, coverage,
    ...(single ? { table: single.table, accepted: single.accepted, pending: single.pending, pendingByReason: single.pendingByReason, total: single.total, coverage: single.coverage, verifyCmd: single.verifyCmd } : {}),
    problems: gates.problems,
  }
}

export async function doStatus({ cwd, stateDir }) {
  const store = storeFor(cwd, stateDir)
  const manifest = await store.readManifest()
  const record = await store.readPinRecord()
  const pin = record?.pin ?? null
  const project = await store.readProject()
  const tables = await store.listTables()
  const channelStats = await store.channelStats()
  const latest = await store.withDb((db) => db.prepare(`
    SELECT d.* FROM decision d JOIN (SELECT MAX(id) AS id FROM decision GROUP BY table_id, record, field) m ON d.id = m.id
  `).all().map((r) => ({ ...r, synthesized: Boolean(r.synthesized) })))
  const accepted = latest.filter((d) => d.status === 'accepted')
  const pending = latest.filter((d) => d.status !== 'accepted')
  const reasons = {}
  for (const d of pending) reasons[d.reason] = (reasons[d.reason] ?? 0) + 1
  const synthesized = accepted.filter((d) => d.synthesized).length
  const runs = await store.runStats()
  const tableInfo = []
  for (const t of tables) {
    const curated = t.config?.delivery ? await store.withDb((db) => readCuratedSafe(db, t.config.delivery)) : null
    tableInfo.push({
      table: t.tableId,
      status: t.status,
      purpose: t.purpose,
      revision: t.revision ?? null,
      pinHash: t.hash ?? null,
      fields: t.config?.fields?.length ?? 0,
      channels: t.config?.channels?.map((c) => c.name) ?? [],
      key: t.config?.delivery?.key ?? null,
      rows: curated ? curated.rows.length : null,
      columns: curated ? curated.header.length : null,
    })
  }
  const readMetaJson = async (key) => {
    const raw = await store.getMeta(key)
    if (!raw) return []
    try { return JSON.parse(raw) } catch { return [] }
  }
  const migration = {
    pending: (await store.getMeta('migration_pending')) === '1',
    at: await store.getMeta('migration_at'),
    recordsAdded: await readMetaJson('migration_records_added'),
    recordsRemoved: await readMetaJson('migration_records_removed'),
  }
  return {
    // Status is a read-only report: a missing pin is a normal project state,
    // not a failed operation. Only an unreadable store should reject.
    ok: true,
    versions: {
      package: pkg.version,
      pin: PIN_VERSION,
      contract: CONTRACT_VERSION,
      stateSchema: STATE_SCHEMA_VERSION,
      schemeRules: 'v2',
    },
    stateDir: store.dir,
    workspace: store.dbPath,
    manifest: manifest ? { files: manifest.entries.length, sha256: manifest.sha256, createdAt: manifest.createdAt, sources: manifest.sources } : null,
    project: project ? { name: project.name, description: project.description } : null,
    pin: pin
      ? {
          version: pin.version,
          id: record.id,
          hash: record.hash,
          algorithm: record.algorithm,
          pinnedAt: record.pinnedAt,
          defaults: pin.defaults ?? {},
          tables: pin.tables?.length ?? 0,
        }
      : null,
    tables: tableInfo,
    exporters: { builtins: listExporters(), project: await store.listExporters() },
    channels: channelStats,
    runs,
    decisions: { total: latest.length, accepted: accepted.length, pending: pending.length, synthesized, byReason: reasons },
    applied: await store.readApplied(),
    migration,
    pendingFile: store.pendingPath,
    lock: await readLock(store),
  }
}

/** Compact plan of what a next compare would cover (no writes). */
export async function coveragePreview(cwd, stateDir, table = null) {
  const store = storeFor(cwd, stateDir)
  const record = await store.readPinRecord()
  if (!record) return null
  const ctx = await tableContext(store, record.pin, table)
  if (ctx.error) return null
  const recordIds = await resolveRecordIds(cwd, ctx.config)
  return {
    table: ctx.table.table,
    records: recordIds.length,
    fields: fieldNames(ctx.config).length,
    cells: recordIds.length * fieldNames(ctx.config).length,
    channels: ctx.config.channels.map((c) => c.name),
    delivery: ctx.config.delivery,
    pinId: record.id,
    pinHash: record.hash,
  }
}

export { activeTables }
