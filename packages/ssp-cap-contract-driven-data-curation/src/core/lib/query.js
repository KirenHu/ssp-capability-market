// lib/query.js — read-only access to the workspace (no writes, no locks).
//
// Every function takes an already-opened DatabaseSync (read-only connection) and
// returns plain JSON-friendly data. The tool layer only renders it.

const DEFAULT_LIMIT = 50

function limitOf(value, fallback = DEFAULT_LIMIT) {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`limit 必须是正整数：${value}`)
  return n
}

function parseJson(text, fallback) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function count(db, sql, ...params) {
  return db.prepare(sql).get(...params)?.n ?? 0
}

function tableFilter(where, params, table, column = 'table_id') {
  if (table) { where.push(`${column} = ?`); params.push(String(table)) }
}

/** Aggregate view: what a dashboard would show. */
export function queryCounts(db, { table } = {}) {
  const dWhere = []
  const dParams = []
  tableFilter(dWhere, dParams, table)
  const dFilter = dWhere.length ? `WHERE ${dWhere.join(' AND ')}` : ''
  const decisions = { total: 0, accepted: 0, pending: 0, byReason: {}, byField: [] }
  for (const row of db.prepare(`SELECT status, COUNT(*) AS n FROM decision ${dFilter} GROUP BY status`).all(...dParams)) {
    decisions.total += row.n
    if (row.status === 'accepted') decisions.accepted += row.n
    else decisions.pending += row.n
  }
  const rWhere = ["status = 'pending'"]
  const rParams = []
  tableFilter(rWhere, rParams, table)
  for (const row of db.prepare(`SELECT reason, COUNT(*) AS n FROM decision WHERE ${rWhere.join(' AND ')} GROUP BY reason ORDER BY n DESC`).all(...rParams)) {
    decisions.byReason[row.reason ?? 'unknown'] = row.n
  }
  decisions.byField = db.prepare(`
    SELECT field,
           SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
    FROM decision ${dFilter} GROUP BY field ORDER BY field
  `).all(...dParams).map((r) => ({ field: r.field, accepted: r.accepted ?? 0, pending: r.pending ?? 0 }))

  const sWhere = []
  const sParams = []
  tableFilter(sWhere, sParams, table)
  const sFilter = sWhere.length ? `WHERE ${sWhere.join(' AND ')}` : ''
  const submissions = db.prepare(`
    SELECT channel, COUNT(DISTINCT batch) AS batches, COUNT(*) AS records
    FROM submission ${sFilter} GROUP BY channel ORDER BY channel
  `).all(...sParams).map((r) => ({ channel: r.channel, batches: r.batches, records: r.records }))
  const valuesSql = sWhere.length
    ? `SELECT COUNT(*) AS n FROM submission_value v JOIN submission s ON s.id = v.submission_id WHERE ${sWhere.map((w) => w.replace('table_id', 's.table_id')).join(' AND ')}`
    : 'SELECT COUNT(*) AS n FROM submission_value'
  const values = count(db, valuesSql, ...sParams)

  const runs = table
    ? db.prepare('SELECT COUNT(*) AS n, MAX(r.created_at) AS last FROM run_table rt JOIN run r ON r.run_id = rt.run_id WHERE rt.table_id = ?').get(table)
    : db.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM run').get()
  const applied = table
    ? db.prepare('SELECT a.run_id, a.applied_at, at2.ops FROM applied_table at2 JOIN applied a ON a.run_id = at2.run_id WHERE at2.table_id = ? ORDER BY a.rowid DESC LIMIT 1').get(table)
    : db.prepare('SELECT run_id, applied_at, ops FROM applied ORDER BY rowid DESC LIMIT 1').get()
  const tables = db.prepare(`
    SELECT r.table_id AS "table", r.status, tp.revision
    FROM table_registry r
    LEFT JOIN table_pin tp ON tp.table_id = r.table_id
      AND tp.revision = (SELECT MAX(revision) FROM table_pin WHERE table_id = r.table_id)
    ORDER BY r.table_id
  `).all().map((r) => ({ table: r.table, status: r.status, revision: r.revision ?? null }))
  return {
    tables,
    decisions,
    submissions,
    values,
    runs: { total: runs?.n ?? 0, lastAt: runs?.last ?? null },
    applied: applied ? { runId: applied.run_id, appliedAt: applied.applied_at, ops: applied.ops } : null,
  }
}

/** Pending cells with their reason and the votes that were present. */
export function queryPending(db, { reason, record, table, limit } = {}) {
  const lim = limitOf(limit)
  const where = ["status = 'pending'"]
  const params = []
  if (reason) { where.push('reason = ?'); params.push(String(reason)) }
  if (record) { where.push('record = ?'); params.push(String(record)) }
  tableFilter(where, params, table)
  const rows = db.prepare(`
    SELECT table_id, record, field, reason, votes, decided_at
    FROM decision WHERE ${where.join(' AND ')}
    ORDER BY table_id, record, field LIMIT ?
  `).all(...params, lim)
  return rows.map((r) => ({
    table: r.table_id,
    record: r.record,
    field: r.field,
    reason: r.reason,
    channels: parseJson(r.votes, []).filter((v) => v.valid && v.present).map((v) => `${v.channel}=${v.raw}`),
    decidedAt: r.decided_at,
  }))
}

/** Latest decision per cell, optionally filtered. */
export function queryCells(db, { record, field, status, table, limit } = {}) {
  const lim = limitOf(limit)
  const where = []
  const params = []
  if (record) { where.push('d.record = ?'); params.push(String(record)) }
  if (field) { where.push('d.field = ?'); params.push(String(field)) }
  if (status) { where.push('d.status = ?'); params.push(String(status)) }
  tableFilter(where, params, table, 'd.table_id')
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = db.prepare(`
    SELECT d.table_id, d.record, d.field, d.status, d.value, d.normalized, d.adopted, d.dissent,
           d.reason, d.synthesized, d.run_id, d.decided_at
    FROM decision d
    JOIN (SELECT table_id, record, field, MAX(id) AS id FROM decision GROUP BY table_id, record, field) latest
      ON latest.id = d.id
    ${filter}
    ORDER BY d.table_id, d.record, d.field LIMIT ?
  `).all(...params, lim)
  return rows.map((r) => ({
    table: r.table_id,
    record: r.record,
    field: r.field,
    status: r.status,
    value: r.value,
    normalized: r.normalized,
    adopted: parseJson(r.adopted, []),
    dissent: parseJson(r.dissent, []),
    reason: r.reason,
    synthesized: Boolean(r.synthesized),
    runId: r.run_id,
    decidedAt: r.decided_at,
  }))
}

/** The votes behind one cell (latest decision). */
export function queryVotes(db, { record, field, table } = {}) {
  if (!record || !field) throw new Error('votes 查询需要 record 与 field')
  const where = ['record = ?', 'field = ?']
  const params = [String(record), String(field)]
  tableFilter(where, params, table)
  const row = db.prepare(`
    SELECT table_id, votes, status, reason FROM decision
    WHERE ${where.join(' AND ')}
    ORDER BY id DESC LIMIT 1
  `).get(...params)
  if (!row) return { table: table ?? null, record, field, found: false, votes: [] }
  return {
    table: row.table_id,
    record,
    field,
    found: true,
    status: row.status,
    reason: row.reason,
    votes: parseJson(row.votes, []),
  }
}

// Latest submission per (table, channel, record), flattened by field. The LEFT
// JOIN keeps a latest submission with no values (values: {}) visible as one row
// with a NULL field, so the record never silently drops out of the read-back;
// voting (createStore().latestSubmissions) stays on the INNER JOIN because an
// empty submission contributes no votes.
function querySubmissionValues(db, { channel, record, table, limit, all = false } = {}) {
  const lim = all ? null : limitOf(limit)
  const where = []
  const params = []
  if (channel) { where.push('s.channel = ?'); params.push(String(channel)) }
  if (record) { where.push('s.record = ?'); params.push(String(record)) }
  tableFilter(where, params, table, 's.table_id')
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = db.prepare(`
    SELECT s.id, s.table_id, s.channel, s.batch, s.record, s.status, s.submitted_at, v.field, v.value, v.evidence
    FROM submission s
    LEFT JOIN submission_value v ON v.submission_id = s.id
    JOIN (SELECT MAX(id) AS id FROM submission GROUP BY table_id, channel, record) m ON m.id = s.id
    ${filter}
    ORDER BY s.table_id, s.channel, s.record, v.field
    ${lim === null ? '' : 'LIMIT ?'}
  `).all(...params, ...(lim === null ? [] : [lim]))
  return rows.map((r) => ({
    id: r.id,
    table: r.table_id,
    channel: r.channel,
    batch: r.batch,
    record: r.record,
    status: r.status,
    field: r.field,
    value: r.value,
    evidence: parseJson(r.evidence, null),
    submittedAt: r.submitted_at,
  }))
}

/** Submission batches; `all: true` lifts the limit. `values: true` returns the latest per-(channel,record) submission flattened by field. */
export function querySubmissions(db, { channel, record, table, limit, values, all } = {}) {
  if (values) return querySubmissionValues(db, { channel, record, table, limit, all })
  const lim = all ? null : limitOf(limit)
  const where = []
  const params = []
  if (channel) { where.push('s.channel = ?'); params.push(String(channel)) }
  if (record) { where.push('s.record = ?'); params.push(String(record)) }
  tableFilter(where, params, table, 's.table_id')
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = db.prepare(`
    SELECT s.id, s.table_id, s.channel, s.batch, s.record, s.status, s.submitted_at,
           (SELECT COUNT(*) FROM submission_value v WHERE v.submission_id = s.id) AS fields
    FROM submission s ${filter}
    ORDER BY s.id DESC ${lim === null ? '' : 'LIMIT ?'}
  `).all(...params, ...(lim === null ? [] : [lim]))
  return rows.map((r) => ({
    id: r.id,
    table: r.table_id,
    channel: r.channel,
    batch: r.batch,
    record: r.record,
    status: r.status,
    fields: r.fields,
    submittedAt: r.submitted_at,
  }))
}

/** Compare runs per table (newest first). */
export function queryRuns(db, { table, limit } = {}) {
  const lim = limitOf(limit)
  const where = []
  const params = []
  tableFilter(where, params, table, 'rt.table_id')
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  return db.prepare(`
    SELECT rt.run_id, rt.table_id, rt.pin_id, rt.summary, r.kind, r.created_at
    FROM run_table rt LEFT JOIN run r ON r.run_id = rt.run_id
    ${filter}
    ORDER BY rt.rowid DESC LIMIT ?
  `).all(...params, lim).map((r) => ({
    runId: r.run_id,
    table: r.table_id,
    pinId: r.pin_id,
    kind: r.kind ?? 'compare',
    summary: parseJson(r.summary, null),
    createdAt: r.created_at,
  }))
}

/** Project metadata: project row, latest pin, registry, exporters, meta keys. `pin: true` attaches the full pin body. */
export function queryMeta(db, { pin: withPin = false } = {}) {
  const project = db.prepare('SELECT id, name, description, created_at, updated_at FROM project WHERE id = 1').get() ?? null
  const pin = db.prepare('SELECT id, hash, algorithm, pinned_at, json FROM pin ORDER BY rowid DESC LIMIT 1').get() ?? null
  const tables = db.prepare(`
    SELECT r.table_id AS "table", r.status, r.purpose, tp.revision, tp.hash
    FROM table_registry r
    LEFT JOIN table_pin tp ON tp.table_id = r.table_id
      AND tp.revision = (SELECT MAX(revision) FROM table_pin WHERE table_id = r.table_id)
    ORDER BY r.table_id
  `).all().map((r) => ({ ...r }))
  const exporters = hasTable(db, 'exporter')
    ? db.prepare('SELECT name, command, args FROM exporter ORDER BY name').all().map((r) => ({ ...r, args: parseJson(r.args, []) }))
    : []
  const meta = hasTable(db, 'meta')
    ? db.prepare('SELECT key, value FROM meta ORDER BY key').all().reduce((acc, row) => ({ ...acc, [row.key]: row.value }), {})
    : {}
  const out = {
    project: project && { name: project.name, description: project.description, createdAt: project.created_at, updatedAt: project.updated_at },
    pin: pin && {
      id: pin.id, hash: pin.hash, algorithm: pin.algorithm, pinnedAt: pin.pinned_at,
      rules: (() => {
        const rules = parseJson(pin.json, {})?.rules
        return rules ? ['validate', 'merge', 'decision', 'verify'].filter((role) => rules[role]).map((role) => ({ role, id: rules[role].id, version: rules[role].version, hash: rules[role].hash })) : []
      })(),
    },
    tables,
    exporters,
    meta,
  }
  if (withPin) out.pinJson = pin ? parseJson(pin.json, null) : null
  return out
}

/** Project- and table-scoped events (newest first). */
export function queryEvents(db, { table, kind, limit } = {}) {
  const lim = limitOf(limit)
  const rows = []
  if (!table) {
    for (const r of db.prepare('SELECT id, at, kind, actor, text, pin_id FROM project_event ORDER BY id DESC LIMIT ?').all(lim)) {
      rows.push({ scope: 'project', table: null, id: r.id, at: r.at, kind: r.kind, actor: r.actor, text: r.text, pinId: r.pin_id })
    }
  }
  const where = []
  const params = []
  tableFilter(where, params, table)
  if (kind) { where.push('kind = ?'); params.push(String(kind)) }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  for (const r of db.prepare(`SELECT id, table_id, at, kind, actor, text, pin_id FROM table_event ${filter} ORDER BY id DESC LIMIT ?`).all(...params, lim)) {
    rows.push({ scope: 'table', table: r.table_id, id: r.id, at: r.at, kind: r.kind, actor: r.actor, text: r.text, pinId: r.pin_id })
  }
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, lim)
}

/** Table inventory: plugin tables plus the curated tables, with row counts. */
export function querySchema(db, { limit } = {}) {
  void limit
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((r) => r.name)
  return tables.map((name) => {
    const columns = db.prepare(`PRAGMA table_info('${name.replaceAll("'", "''")}')`).all()
      .map((c) => ({ name: c.name, type: c.type, notNull: Boolean(c.notnull) }))
    const rows = hasTable(db, name) ? count(db, `SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`) : 0
    return { table: name, rows, columns }
  })
}


/** Field-level status: submitted records, accepted and pending decisions per field. */
export function queryCoverage(db, { table } = {}) {
  const tables = table
    ? [{ table_id: String(table) }]
    : db.prepare("SELECT table_id FROM table_registry WHERE status = 'active' ORDER BY table_id").all()
  const out = []
  for (const t of tables) {
    const pin = db.prepare('SELECT json FROM table_pin WHERE table_id = ? ORDER BY revision DESC LIMIT 1').get(t.table_id)
    const config = parseJson(pin?.json, {})
    const fieldNames = (config.fields ?? []).map((f) => f.name)
    const submitted = new Map(db.prepare(`
      SELECT sv.field AS field, COUNT(DISTINCT s.record) AS n
      FROM submission_value sv JOIN submission s ON s.id = sv.submission_id
      WHERE s.table_id = ? AND sv.value IS NOT NULL AND sv.value <> ''
      GROUP BY sv.field`).all(t.table_id).map((r) => [r.field, r.n]))
    const decisions = new Map()
    for (const r of db.prepare(`
      SELECT d.field AS field, d.status AS status, COUNT(*) AS n
      FROM decision d
      WHERE d.table_id = ? AND d.id = (
        SELECT MAX(d2.id) FROM decision d2
        WHERE d2.table_id = d.table_id AND d2.record = d.record AND d2.field = d.field)
      GROUP BY d.field, d.status`).all(t.table_id)) {
      if (!decisions.has(r.field)) decisions.set(r.field, { accepted: 0, pending: 0 })
      decisions.get(r.field)[r.status === 'accepted' ? 'accepted' : 'pending'] += r.n
    }
    const fields = [...new Set([...fieldNames, ...submitted.keys(), ...decisions.keys()])].map((field) => ({
      field,
      submitted: submitted.get(field) ?? 0,
      accepted: decisions.get(field)?.accepted ?? 0,
      pending: decisions.get(field)?.pending ?? 0,
    }))
    out.push({ table: t.table_id, fields })
  }
  return out
}

/** Ledger rows (one per written cell), newest first. `total` counts matches before `limit`. */
export function queryLedger(db, { apply_run_id, applyRunId, record, field, table, changed, limit } = {}) {
  const lim = limitOf(limit)
  const where = []
  const params = []
  const applyId = apply_run_id ?? applyRunId
  if (applyId) { where.push('l.apply_run_id = ?'); params.push(String(applyId)) }
  if (record) { where.push('l.record = ?'); params.push(String(record)) }
  if (field) { where.push('l.field = ?'); params.push(String(field)) }
  if (changed !== undefined && changed !== null) {
    const flag = changed === true || changed === 'true' || changed === 1 || changed === '1'
    where.push('l.changed = ?'); params.push(flag ? 1 : 0)
  }
  tableFilter(where, params, table, 'l.table_id')
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = count(db, `SELECT COUNT(*) AS n FROM ledger l ${filter}`, ...params)
  const rows = db.prepare(`
    SELECT l.id, l.table_id, l.applied_at, l.record, l.field, l.old_value, l.new_value, l.adopted, l.dissent,
           l.evidence, l.run_id, l.decision_id, l.apply_run_id, l.changed
    FROM ledger l ${filter}
    ORDER BY l.applied_at DESC, l.id DESC LIMIT ?
  `).all(...params, lim)
  return {
    total,
    rows: rows.map((r) => ({
      id: r.id,
      table: r.table_id,
      appliedAt: r.applied_at,
      record: r.record,
      field: r.field,
      oldValue: r.old_value,
      newValue: r.new_value,
      adopted: parseJson(r.adopted, []),
      dissent: parseJson(r.dissent, []),
      evidence: parseJson(r.evidence, []),
      runId: r.run_id,
      decisionId: r.decision_id,
      applyRunId: r.apply_run_id,
      changed: Boolean(r.changed),
    })),
  }
}

/**
 * Stale gaps: cells of the current pin's record set × contract fields that were
 * never submitted in a channel. `channel` is a channel name, or 'any' (missing
 * in at least one declared channel) / 'all' (missing in every declared channel).
 * Existence is judged by submission_value rows ever written for that
 * (table, channel, record, field): an empty string counts as submitted, and
 * pin_id / timestamps are not consulted. `recordsByTable` lets the caller pass
 * record lists resolved from the workspace for non-list record kinds.
 */
export function queryStale(db, { channel, record, field, table, limit, recordsByTable } = {}) {
  const lim = limitOf(limit)
  const ch = channel === undefined || channel === null ? '' : String(channel).trim()
  if (!ch) throw new Error('what="stale" 必须指定 channel：通道名，或 any（任一通道缺）/ all（所有通道都缺）')
  const mode = ch === 'any' || ch === 'all' ? ch : 'channel'
  const pinRow = db.prepare('SELECT json FROM pin ORDER BY rowid DESC LIMIT 1').get()
  const pin = parseJson(pinRow?.json, null)
  if (!pin || !Array.isArray(pin.tables)) throw new Error('尚未签署 pin：stale 需要当前 pin 的记录集与字段清单')
  const statusOf = new Map((pin.registry ?? []).map((r) => [r.tableId, r.status]))
  let tables = pin.tables.filter((t) => (t.status ?? statusOf.get(t.table) ?? 'active') === 'active')
  if (table) tables = tables.filter((t) => t.table === String(table))
  const recordFilter = record !== undefined && record !== null ? String(record) : null
  const fieldFilter = field !== undefined && field !== null ? String(field) : null
  let total = 0
  const rows = []
  for (const t of tables) {
    const tp = db.prepare('SELECT json FROM table_pin WHERE table_id = ? ORDER BY revision DESC LIMIT 1').get(t.table)
    const config = parseJson(tp?.json, null)
    if (!config) throw new Error(`表 ${t.table} 缺少表级 pin 记录：无法确定契约字段与通道`)
    const fields = (config.fields ?? []).map((f) => f.name).filter(Boolean)
    const channels = (config.channels ?? []).map((c) => c.name).filter(Boolean)
    if (mode === 'channel' && !channels.includes(ch)) {
      throw new Error(`通道 ${ch} 未在表 ${t.table} 声明（可用：${channels.join(', ')}；或 any / all）`)
    }
    let records
    if (recordsByTable && Object.prototype.hasOwnProperty.call(recordsByTable, t.table)) {
      records = recordsByTable[t.table]
    } else if (config.records?.kind === 'list' && Array.isArray(config.records.values)) {
      records = config.records.values
    } else {
      throw new Error(`表 ${t.table} 的记录集（${config.records?.kind ?? '未知'}）无法在查询层展开：stale 需要已解析的记录清单`)
    }
    const submitted = new Set()
    for (const r of db.prepare(`
      SELECT DISTINCT s.channel AS channel, s.record AS record, sv.field AS field
      FROM submission_value sv JOIN submission s ON s.id = sv.submission_id
      WHERE s.table_id = ?`).all(t.table)) {
      submitted.add(`${r.channel}\u0000${r.record}\u0000${r.field}`)
    }
    for (const rec of records) {
      const recId = String(rec)
      if (recordFilter !== null && recId !== recordFilter) continue
      for (const f of fields) {
        if (fieldFilter !== null && f !== fieldFilter) continue
        let missingIn
        if (mode === 'channel') {
          if (submitted.has(`${ch}\u0000${recId}\u0000${f}`)) continue
          missingIn = [ch]
        } else {
          missingIn = channels.filter((c) => !submitted.has(`${c}\u0000${recId}\u0000${f}`))
          if (mode === 'any' && missingIn.length === 0) continue
          if (mode === 'all' && missingIn.length !== channels.length) continue
        }
        total += 1
        if (rows.length < lim) rows.push({ table: t.table, record: recId, field: f, missingIn })
      }
    }
  }
  return { total, rows, channel: ch, mode }
}

export const QUERY_KINDS = ['counts', 'pending', 'cells', 'votes', 'submissions', 'runs', 'meta', 'events', 'schema', 'coverage', 'ledger', 'stale']

export function runQuery(db, { what, ...filters }) {
  switch (what) {
    case 'counts': return queryCounts(db, filters)
    case 'pending': return queryPending(db, filters)
    case 'cells': return queryCells(db, filters)
    case 'votes': return queryVotes(db, filters)
    case 'submissions': return querySubmissions(db, filters)
    case 'runs': return queryRuns(db, filters)
    case 'meta': return queryMeta(db, filters)
    case 'events': return queryEvents(db, filters)
    case 'schema': return querySchema(db, filters)
    case 'coverage': return queryCoverage(db, filters)
    case 'ledger': return queryLedger(db, filters)
    case 'stale': return queryStale(db, filters)
    default: throw new Error(`未知的查询类型：${what}（可用：${QUERY_KINDS.join(', ')}）`)
  }
}

export { querySubmissionValues }
